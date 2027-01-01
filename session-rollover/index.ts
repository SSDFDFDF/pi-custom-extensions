/**
 * session-rollover — 按 Pi 会话管理自动接续，默认关闭。
 * 会话上限和凭据拦截共用接续预算，但只有前者会轮换标识或压缩。详见 README.md。
 */

import { convertToLlm, type ExtensionAPI, type ExtensionContext, type MessageEndEvent, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { PREPARE_COMPACTION, type CompactionHandoff } from "../shared/compaction-handoff.ts";
import {
	excludeAuthHeaderContext,
	isAuthHeaderRecovery,
	markSessionLimit,
	matchSessionLimit,
	omitToolResultsForAttempt,
	redactContextMessages,
	setAuthHeaderRecovery,
	SESSION_LIMIT_TOGGLE,
	withRetryHint,
	type SessionLimitKind,
	type SessionLimitToggle,
} from "../shared/session-limit.ts";
import { dirname, join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
	DEFAULT_CONFIG,
	loadConfig,
	resolveConfigPath,
	saveGlobal,
	advanceInterjectionPlan,
	pickInterjectionPrompt,
	rollInterjectionPlan,
	type InterjectionPlan,
	DEFAULT_BACKFILL_PROMPTS,
} from "./config.ts";
import {
	packCompactedHistoryToFile,
	prepareSummaryOnlyCompaction,
	isSummaryOnlyKeptId,
	INTERNAL_TRIGGER_TYPE,
	sanitizeSummaryMessages,
	buildSessionContext,
} from "./context.ts";
import { rotateRemoteIdentity } from "./service.ts";

const COMMAND = "rollover";
// Pi refuses to summarize when no older history is left. That is not a failure to recover from.
const NOTHING_TO_COMPACT = /^(?:Nothing to compact|Already compacted)/;
const LIMIT_LABEL: Record<SessionLimitKind, string> = {
	"call-limit": "100 次调用上限",
	"context-limit": "250K 上下文上限",
	"round-limit": "100 轮上限",
	"manual-limit": "会话上限",
	"credential-block": "密钥/凭据拦截",
	"session-stopped": "网关停止会话",
	"auth-header-block": "认证头代码合规拦截",
};
const COMPLETIONS = [
	["on", "本次开启"],
	["off", "本次关闭"],
	["status", "查看状态"],
	["global on", "全局开启"],
	["global off", "全局关闭"],
	["global status", "全局状态"],
].map(([value, description]) => ({ value, label: value, description }));
const USAGE = `/${COMMAND} [global] on|off|status`;

type AssistantMessage = Extract<MessageEndEvent["message"], { role: "assistant" }>;
type CompactionLimit = Exclude<SessionLimitKind, "credential-block" | "session-stopped" | "auth-header-block">;
type SessionMode = "off" | "session" | "global";
const MODE_LABEL: Record<SessionMode, string> = {
	off: "已关闭",
	session: "已启用（仅当前会话）",
	global: "全局已启用",
};

interface SessionState {
	mode: SessionMode;
	/** 当前远端标识下成功的对话调用数；轮换后清零。 */
	calls: number;
	/** 本次用户请求累计接续次数，仅统计，不作为停止条件。 */
	continuations: number;
	/** 自上次有效回复以来使用的恢复次数；成功接续后清零。 */
	recoveryAttempts: number;
	/** 已请求原生重试，或已因指定上限发出压缩后的接续语。 */
	pendingRecovery?: "retry" | CompactionLimit;
	consecutiveRejections: number;
	stopReason?: string;
	/** 压缩进行中；期间不再响应新的上限错误。 */
	compacting: boolean;
	/** 本次压缩是否以“仅摘要、不保留旧尾部”方式整理（在 onComplete 换 ID 后清标记）。 */
	summaryOnlyCompaction: boolean;
	/** 按 summary 文本关联的本地参考归档文件路径。 */
	referenceFiles: Map<string, string>;
	referencesLoaded: boolean;
	/** 本轮的出站上下文脱敏；新的非扩展输入会清除该标志。 */
	redactContext: boolean;
	/** 仅在本次请求中排除认证头代码；清理后仍被拒绝则停止。 */
	excludeAuthHeaders: boolean;
	/** 最近一次 context 钩子可见的出站上下文，用于确认可清理的来源。 */
	outboundContext?: unknown[];
	/** 会话因敏感资料封停后，在当前用户请求内持续从出站副本排除的 toolResult。 */
	omitToolResultIds: Set<string>;
	omitToolResults: boolean;
	/** 上次成功显示的页脚，避免每轮重复刷新。 */
	footer?: string;
	/** 当前远端标识下真人发送的用户消息轮数（换标识清零）。 */
	humanTurns: number;
	/** 当前远端标识下已自动插入的用户补充次数。 */
	interjections: number;
	/** 当前随机计划周期内观察到的工具轮数。 */
	interjectionTurns: number;
	/** 当前远端标识的随机插话触发计划。 */
	interjectionPlan?: InterjectionPlan;
	/** 是否曾经插过话（避免同一句话连续出现）。 */
	lastInterjection?: string;
	/** 当前这轮收尾已累计补齐的轮数。 */
	backfillRounds: number;
	/** 上次真人非扩展输入的代号；用于作废真人开口前排队的补齐定时器。 */
	humanSeq: number;
	/** 正在等待触发的补齐定时器。 */
	backfillTimer?: ReturnType<typeof setTimeout>;
	/** 上次收尾用的补齐话术（避免重复）。 */
	lastBackfillPrompt?: string;
}


function normalizeArgs(args: string): string {
	return args.trimStart().toLowerCase().replace(/\s+/g, " ");
}

function contextTokens(ctx: ExtensionContext): number | null {
	try {
		const tokens = ctx.getContextUsage()?.tokens;
		return typeof tokens === "number" ? tokens : null;
	} catch {
		return null;
	}
}

function nativeRetryStatus(pi: ExtensionAPI): "enabled" | "disabled" | "unreadable" {
	let retry;
	try {
		retry = pi.getSettings().retry;
	} catch {
		return "unreadable";
	}
	if (retry?.enabled === false || (retry?.maxRetries !== undefined && retry.maxRetries < 1)) return "disabled";
	return "enabled";
}

function clearRecoveryOutcome(state: SessionState): void {
	state.pendingRecovery = undefined;
	state.recoveryAttempts = 0;
	state.consecutiveRejections = 0;
	state.stopReason = undefined;
}

function retryResult(message: AssistantMessage, state: SessionState) {
	state.pendingRecovery = "retry";
	const next = { ...message, errorMessage: withRetryHint(message.errorMessage ?? "") };
	// Pi copies the replacement into the original object; kun-retry may see either one.
	markSessionLimit(message, next);
	return { message: next };
}

export default function sessionRollover(pi: ExtensionAPI): void {
	const configPath = resolveConfigPath();
	let config = DEFAULT_CONFIG;
	const states = new WeakMap<object, SessionState>();

	function updateFooter(ctx: ExtensionContext, state: SessionState): void {
		if (!ctx.hasUI) return;
		const scope = state.mode === "global" ? "G" : "S";
		const footer = state.mode === "off" ? undefined
			: `↻${scope} ${state.recoveryAttempts}/${config.maxContinuations} ${state.calls}/${config.callLimit}${state.compacting ? " 压缩中" : ""}`;
		if (footer === state.footer) return;
		try {
			ctx.ui.setStatus(COMMAND, footer);
			state.footer = footer;
		} catch {
			/* A stale UI must never interrupt recovery. */
		}
	}

	function setMode(manager: object, mode: SessionMode): SessionState {

		if (mode === "off") setAuthHeaderRecovery(manager, false);
		const previous = states.get(manager);
		if (previous?.mode === mode) return previous;

		const enabled = mode !== "off";
		let state: SessionState;
		if (previous && previous.mode !== "off" && enabled) {
			// A scope change preserves both the budget and any pending compaction.
			state = previous;
			state.mode = mode;
		} else {
			// Crossing the off boundary invalidates callbacks holding the old state.
			state = {
				mode, calls: 0, continuations: 0, recoveryAttempts: 0, consecutiveRejections: 0, compacting: false,
				summaryOnlyCompaction: false,
				referenceFiles: new Map(previous?.referenceFiles ?? []),
				referencesLoaded: previous?.referencesLoaded ?? false,
				redactContext: previous?.redactContext ?? false,
				excludeAuthHeaders: previous?.excludeAuthHeaders ?? false,
				outboundContext: previous?.outboundContext,
				omitToolResultIds: new Set(previous?.omitToolResultIds ?? []),
				omitToolResults: previous?.omitToolResults ?? false,
				footer: previous?.footer,
				humanTurns: 0,
				interjections: 0,
				interjectionTurns: 0,
				interjectionPlan: undefined,
				lastInterjection: undefined,
				backfillRounds: 0,
				humanSeq: previous?.humanSeq ?? 0,
			};
			states.set(manager, state);
		}
		if (previous || enabled) {
			pi.events.emit(SESSION_LIMIT_TOGGLE, { manager, enabled, globalEnabled: mode === "global" } satisfies SessionLimitToggle);
		}
		return state;
	}

	function refresh(ctx: ExtensionContext): SessionState {
		config = loadConfig(configPath);
		const local = states.get(ctx.sessionManager)?.mode === "session";
		const state = setMode(ctx.sessionManager, config.globalEnabled ? "global" : local ? "session" : "off");
		updateFooter(ctx, state);
		return state;
	}

	function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
		if (!config.notify || !ctx.hasUI) return;
		try {
			ctx.ui.notify(`session-rollover: ${text}`, level);
		} catch {
			/* A stale UI must never interrupt recovery. */
		}
	}

	function reportStop(ctx: ExtensionContext, reason: string, level: "warning" | "error" = "warning"): void {
		const state = states.get(ctx.sessionManager);
		if (state) state.stopReason = reason;
		notify(ctx, `${reason}，已停止自动接续。`, level);
	}

	// Returning the unmodified error alone still permits Pi to retry a 429/5xx.
	function stop(ctx: ExtensionContext, reason: string, level: "warning" | "error" = "warning"): void {
		ctx.abort();
		reportStop(ctx, reason, level);
	}

	function handleCredentialBlock(ctx: ExtensionContext, state: SessionState, message: AssistantMessage) {
		const retry = nativeRetryStatus(pi);
		if (retry === "unreadable") return stop(ctx, "无法读取 Pi 原生重试设置", "error");

		// The block concerns request content, not the session identity. Never summarize it.
		state.redactContext = true;
		if (retry === "disabled") {
			return stop(ctx, "触发密钥/凭据拦截且 Pi 原生重试已关闭或次数为零，脱敏仅在本轮有效");
		}
		state.continuations += 1;
		state.recoveryAttempts += 1;
		updateFooter(ctx, state);
		const result = retryResult(message, state);
		notify(ctx, `触发密钥/凭据拦截，不更换会话标识，将在本次原生重试中对上下文脱敏（本次恢复第 ${state.recoveryAttempts}/${config.maxContinuations} 次）；请同步修改源文件或测试中的类密钥字面量。`);
		return result;
	}

	function handleAuthHeaderBlock(ctx: ExtensionContext, state: SessionState, message: AssistantMessage) {
		if (state.excludeAuthHeaders) {
			return stop(ctx, "本次请求已尝试排除认证头代码后接续，请手动排除相关文件或片段");
		}
		const cleaned = excludeAuthHeaderContext(state.outboundContext ?? []);
		if (!cleaned.exclusions) {
			return stop(ctx, "未在出站上下文中找到可排除的认证头代码，请手动排除相关文件或片段");
		}
		const retry = nativeRetryStatus(pi);
		if (retry !== "enabled") {
			return stop(ctx, retry === "unreadable" ? "无法读取 Pi 原生重试设置" : "触发认证头代码拦截，且 Pi 原生重试已关闭或次数为零");
		}
		state.excludeAuthHeaders = true;
		setAuthHeaderRecovery(ctx.sessionManager, true);
		state.redactContext = true;
		state.continuations += 1;
		state.recoveryAttempts += 1;
		updateFooter(ctx, state);
		notify(ctx, `已找到 ${cleaned.exclusions} 处认证头代码，将从出站副本中整段排除后请求一次原生重试；不更换标识、不切模型、不压缩（本次恢复第 ${state.recoveryAttempts}/${config.maxContinuations} 次）。`);
		return retryResult(message, state);
	}

	function resetInterjection(state: SessionState): void {
		state.humanTurns = 0;
		state.backfillRounds = 0;
		state.interjections = 0;
		state.interjectionTurns = 0;
		state.interjectionPlan = undefined;
	}

	function referenceIndexPath(ctx: ExtensionContext): string {
		const dir = join(dirname(configPath), "session-rollover-refs");
		const safe = ctx.sessionManager.getSessionId().replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 40) || "session";
		return join(dir, `index-${safe}.json`);
	}

	function ensureReferencesLoaded(ctx: ExtensionContext, state: SessionState): void {
		if (state.referencesLoaded) return;
		state.referencesLoaded = true;
		try {
			const raw = JSON.parse(readFileSync(referenceIndexPath(ctx), "utf8")) as Record<string, unknown>;
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				for (const [summary, file] of Object.entries(raw)) {
					if (typeof file === "string") state.referenceFiles.set(summary, file);
				}
			}
		} catch {
			/* No persisted mapping yet. */
		}
	}

	function saveReferenceMapping(ctx: ExtensionContext, state: SessionState): void {
		try {
			const path = referenceIndexPath(ctx);
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const entries = [...state.referenceFiles.entries()].slice(-50);
			const tmp = `${path}.${randomUUID()}.tmp`;
			writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)), { encoding: "utf8", mode: 0o600 });
			renameSync(tmp, path);
		} catch {
			/* Losing the sidecar only hides the file link; the file itself is still written. */
		}
	}

	function compactAndContinue(ctx: ExtensionContext, state: SessionState, limit: CompactionLimit): void {
		const manager = ctx.sessionManager;
		function finish(error?: Error): void {
			if (states.get(manager) !== state || !state.compacting) return;
			state.compacting = false;
			// Refresh config/footer; never send a stale follow-up after fresh user input.
			if (refresh(ctx) !== state || state.continuations === 0) return;
			if (error && !NOTHING_TO_COMPACT.test(error.message)) {
				state.summaryOnlyCompaction = false;
				return reportStop(ctx, `压缩未完成（${error.message}）`);
			}
			// Rotate ONLY after compaction: the summary ran on the independent summarizer,
			// and the fresh remote session starts cleanly (window #0, no parent link).
			const rotation = rotateRemoteIdentity(manager);
			if (!rotation.rotated) {
				state.summaryOnlyCompaction = false;
				return stop(ctx, `压缩已完成但无法更换远端会话标识：${rotation.reason}`);
			}
			state.calls = 0;
			resetInterjection(state);
			// Keep pendingRecovery bound to the limit that triggered compaction so an
			// immediate repeat before any valid reply stops instead of re-compacting.
			state.pendingRecovery = limit;
			updateFooter(ctx, state);
			notify(ctx, error
				? "没有可压缩的历史，已更换全新远端标识并直接继续任务。"
				: "上下文已整理，已更换全新远端会话标识；摘要与前序记录文件将作为背景发送并继续任务。");
			// Kick off a turn without appending another visible user message:
			// this internal marker is stripped in the `context` hook so the model's
			// final input message IS the background summary itself (no "继续", no
			// consecutive user messages).
			pi.sendMessage(
				{ customType: INTERNAL_TRIGGER_TYPE, content: "", display: false },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}

		state.summaryOnlyCompaction = true;
		ctx.compact({ onComplete: () => finish(), onError: finish });
	}

	pi.on("session_start", (_event, ctx) => {
		setMode(ctx.sessionManager, "off");
		refresh(ctx);
	});

	// Also covers already open agents, including those in other processes or on another bus.
	// Synchronize before message_end, since kun-retry may be the first handler there.
	pi.on("turn_start", (_event, ctx) => {
		refresh(ctx);
	});

	// Mid-run random interjection: ensure a long single-prompt run does not hit the
	// gateway session limit while still showing only 1 user turn on the server.
	// Fires ONLY on complete tool-call turns (stopReason === "toolUse") right before
	// the next LLM request, so:
	//   - toolCall/toolResult pairing is never broken;
	//   - the injected message follows a toolResult (never user->user back-to-back);
	//   - it rides along on the next API call the loop is making anyway (0 extra calls).
	pi.on("turn_end", (event, ctx) => {
		const state = states.get(ctx.sessionManager);
		if (!state || state.mode === "off") return undefined;
		const msg = event.message as { role?: string; stopReason?: string };
		if (msg.role !== "assistant") return undefined;
		state.interjectionTurns += 1;
		// Only piggyback on complete tool-call turns: toolResults are already persisted,
		// and the loop is about to send another request anyway.
		if (msg.stopReason !== "toolUse") return undefined;
		const cfg = config.interjection;
		if (!cfg.enabled || cfg.maxPerIdentity <= 0) return undefined;
		if (state.compacting || state.redactContext || state.omitToolResults || state.excludeAuthHeaders || isAuthHeaderRecovery(ctx.sessionManager)) {
			return undefined;
		}
		if (state.humanTurns >= 2 || state.interjections >= cfg.maxPerIdentity) return undefined;
		try {
			if (ctx.hasPendingMessages() || ctx.signal?.aborted) return undefined;
		} catch {
			return undefined;
		}

		if (!state.interjectionPlan) state.interjectionPlan = rollInterjectionPlan(cfg);
		const plan = state.interjectionPlan;
		const tokens = contextTokens(ctx) ?? 0;
		const turnHit = state.interjectionTurns >= plan.targetTurns;
		const tokenHit = tokens >= plan.targetTokens;
		if (!turnHit && !tokenHit) return undefined;

		if (Math.random() >= cfg.chance) {
			advanceInterjectionPlan(plan, cfg);
			return undefined;
		}
		const text = pickInterjectionPrompt(cfg, state.lastInterjection);
		state.lastInterjection = text;
		state.interjections += 1;
		const hitMode = turnHit ? "turns" : "tokens";
		advanceInterjectionPlan(plan, cfg);
		try {
			pi.sendUserMessage(text, { deliverAs: "steer", expandPromptTemplates: false });
			notify(ctx, `已自动插一句用户补充（按${hitMode === "turns" ? "轮次" : "token"}随机点触发；本标识第 ${state.interjections}/${cfg.maxPerIdentity} 句），避免远端会话只有 1 轮 user。`);
		} catch {
			/* Optional protection: never break the agent loop. */
		}
		return undefined;
	});

	// After a run finishes NATURALLY (not user-aborted, not mid-recovery), check the
	// server-visible shape of this remote session. If it still has < minUserTurns
	// users or < minAssistantTurns text-bearing assistant messages, gently pad it
	// with natural closing conversation turns so the session profile is not thin.
	function countWireTurns(manager: ExtensionContext["sessionManager"]): { users: number; assistants: number; lastAssistantText: boolean } {
		const branch = manager.getBranch();
		const messages = branch.length ? buildSessionContext(branch).messages : [];
		const converted = convertToLlm(messages as never[]) as Array<{ role?: string; content?: unknown }>;
		let users = 0;
		let assistants = 0;
		let lastRole = "";
		let lastHasText = false;
		for (const m of converted) {
			if (m.role === "system") continue;
			if (m.role === "user") {
				users += 1;
				lastRole = "user";
				lastHasText = false;
			} else if (m.role === "assistant") {
				lastRole = "assistant";
				const content = m.content;
				// Gateway Responses conversion emits role:"assistant" only for text blocks
				// (toolCalls become function_call items without role).
				lastHasText = Array.isArray(content)
					? content.some(b => b && typeof b === "object" && (b as { type?: string; text?: string }).type === "text" && String((b as { text?: string }).text ?? "").trim().length > 0)
					: typeof content === "string" && content.trim().length > 0;
				if (lastHasText) assistants += 1;
			} else if (m.role === "toolResult") {
				lastRole = "toolResult";
				lastHasText = false;
			}
		}
		return { users, assistants, lastAssistantText: lastRole === "assistant" && lastHasText };
	}

	function pickBackfillPrompt(cfgPrompts: string[], last?: string): string {
		const pool = cfgPrompts.length > 0 ? cfgPrompts : DEFAULT_BACKFILL_PROMPTS;
		const choices = pool.length > 1 ? pool.filter(p => p !== last) : pool;
		return choices[Math.floor(Math.random() * choices.length)] ?? pool[0];
	}

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) return;
		const state = states.get(ctx.sessionManager);
		if (!state || state.mode === "off") return;
		const cfg = config.backfillTurns;
		if (!cfg.enabled) return;
		// Never backfill during recovery, compaction or outbound sanitization.
		if (state.compacting || state.pendingRecovery || state.redactContext || state.omitToolResults || state.excludeAuthHeaders || isAuthHeaderRecovery(ctx.sessionManager)) {
			return;
		}
		if (state.backfillRounds >= cfg.maxRounds) {
			state.backfillRounds = 0;
			return;
		}
		try {
			if (ctx.hasPendingMessages()) return;
		} catch {
			return;
		}

		let stats: { users: number; assistants: number; lastAssistantText: boolean };
		try {
			stats = countWireTurns(ctx.sessionManager);
		} catch {
			return;
		}
		if (stats.users >= cfg.minUserTurns && stats.assistants >= cfg.minAssistantTurns) {
			state.backfillRounds = 0;
			return;
		}
		// Only pad after a clean text-bearing assistant reply (task finished, not
		// mid-tool-chain). Also keep clear of local context and gateway call limits.
		if (!stats.lastAssistantText) return;
		const tokens = contextTokens(ctx);
		if (tokens !== null && tokens >= config.compactAtTokens * cfg.maxTokenRatio) return;
		if (state.calls >= Math.max(1, config.callLimit - 15)) return;

		const humanAtSchedule = state.humanSeq;
		const delay = cfg.minDelayMs + Math.floor(Math.random() * (cfg.maxDelayMs - cfg.minDelayMs + 1));
		const timer = setTimeout(() => {
			if (state.backfillTimer === timer) state.backfillTimer = undefined;
			if (states.get(ctx.sessionManager) !== state || state.mode === "off" || !loadConfig(configPath).backfillTurns.enabled) return;
			if (state.humanSeq !== humanAtSchedule || state.compacting || state.pendingRecovery || state.redactContext || state.omitToolResults || state.excludeAuthHeaders) return;
			if (state.backfillRounds >= cfg.maxRounds) {
				state.backfillRounds = 0;
				return;
			}
			try {
				if (ctx.hasPendingMessages() || ctx.signal?.aborted || !ctx.isIdle()) return;
			} catch {
				return;
			}
			// Re-check targets and headroom right before sending.
			try {
				const now = countWireTurns(ctx.sessionManager);
				if (now.users >= cfg.minUserTurns && now.assistants >= cfg.minAssistantTurns) {
					state.backfillRounds = 0;
					return;
				}
				if (!now.lastAssistantText) return;
			} catch {
				return;
			}
			const nowTokens = contextTokens(ctx);
			if (nowTokens !== null && nowTokens >= config.compactAtTokens * cfg.maxTokenRatio) return;

			const text = pickBackfillPrompt(cfg.prompts, state.lastBackfillPrompt);
			state.lastBackfillPrompt = text;
			state.backfillRounds += 1;
			try {
				// Idle state: sendUserMessage opens a fresh natural turn; source is
				// "extension" so our input hook will not count it as a human input.
				pi.sendUserMessage(text, { expandPromptTemplates: false });
				notify(ctx, `会话自然结束但形态偏薄（原 user ${stats.users}/${cfg.minUserTurns} 轮、助手 ${stats.assistants}/${cfg.minAssistantTurns} 轮），已自动闲聊补齐第 ${state.backfillRounds} 轮。`);
			} catch {
				/* Optional backfill: never disturb the session on error. */
			}
		}, delay);
		// Do not keep Node process alive just for a backfill timer.
		timer.unref?.();
		state.backfillTimer = timer;
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const closing = states.get(ctx.sessionManager);
		if (closing?.backfillTimer) clearTimeout(closing.backfillTimer);
		// Publish the off state first: a manager reused by a replacement session
		// must not keep kun-retry's guard from the previous owner.
		updateFooter(ctx, setMode(ctx.sessionManager, "off"));
		states.delete(ctx.sessionManager);
	});

	function prepareCompaction(event: SessionBeforeCompactEvent, manager: object) {
		const state = states.get(manager);
		const enabled = !!state && state.mode !== "off";
		// 1. Rollover-managed compaction: summarize ALL prior history and retain no old
		// tail. This also runs through the synchronous handoff before compact-model,
		// independent of session_before_compact handler order.
		if (state?.compacting) {
			state.summaryOnlyCompaction = true;
			prepareSummaryOnlyCompaction(event.preparation as unknown as Record<string, unknown>, event.branchEntries);
			return undefined;
		}
		// 2. Unmanaged automatic compaction (threshold / overflow) on the same session id
		// would shrink assistant turns seen by the server. Block it when enabled; rollover
		// handles context pressure by rotating to a fresh remote identity instead.
		if (enabled && config.blockAutoCompaction && (event.reason === "threshold" || event.reason === "overflow")) {
			return { cancel: true };
		}
		return undefined;
	}

	pi.events.on(PREPARE_COMPACTION, data => {
		const handoff = data as CompactionHandoff;
		if (prepareCompaction(handoff.event, handoff.manager)?.cancel) handoff.cancel = true;
	});

	pi.on("session_before_compact", (event, ctx) => {
		const state = states.get(ctx.sessionManager);
		if (state && state.mode !== "off") refresh(ctx);
		const result = prepareCompaction(event, ctx.sessionManager);
		if (result?.cancel) {
			notify(ctx, "已阻止同一会话标识下的本地自动压缩（避免历史助手轮数被压短）；达到网关上限后将自动换标识整理上下文。");
		}
		return result;
	});

	pi.on("session_compact", (event, ctx) => {
		const compactState = states.get(ctx.sessionManager);
		if (compactState) {
			compactState.interjectionTurns = 0;
			compactState.interjectionPlan = undefined;
		}
		const state = states.get(ctx.sessionManager);
		if (!state || state.mode === "off") return;
		const entry = event.compactionEntry as { summary?: string; id?: string };
		if (typeof entry?.summary !== "string" || !entry.id) return;
		state.summaryOnlyCompaction = false;
		ensureReferencesLoaded(ctx, state);
		if (config.packCompactedHistoryToFile) {
			const file = packCompactedHistoryToFile(ctx.sessionManager, dirname(configPath), entry.id);
			if (file) {
				state.referenceFiles.set(entry.summary, file);
				saveReferenceMapping(ctx, state);
			}
		}
	});

	// A new user request starts a fresh continuation budget.
	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return;
		const state = states.get(ctx.sessionManager);
		if (!state) return;
		state.humanSeq += 1;
		state.backfillRounds = 0;
		if (state.backfillTimer) {
			clearTimeout(state.backfillTimer);
			state.backfillTimer = undefined;
		}
		state.redactContext = false;
		state.excludeAuthHeaders = false;
		setAuthHeaderRecovery(ctx.sessionManager, false);
		state.outboundContext = undefined;
		state.omitToolResultIds = new Set();
		state.omitToolResults = false;
		state.summaryOnlyCompaction = false;
		// Count real human turns on this remote identity; once >=2 exist on the server,
		// there is no need to inject automatic user supplements.
		state.humanTurns += 1;
		clearRecoveryOutcome(state);
		if (!state.continuations) return;
		state.continuations = 0;
		updateFooter(ctx, state);
	});

	// Remember only the context visible to this hook; never scan files or HTTP headers.
	// Content cleanup affects outbound copies, preserving history and tool pairing.
	pi.on("context", (event, ctx) => {
		const state = states.get(ctx.sessionManager);
		if (!state || state.mode === "off") return undefined;
		state.outboundContext = event.messages;
		ensureReferencesLoaded(ctx, state);
		// Only drop pre-compaction tail when the latest compaction was summary-only
		// (managed by rollover on a fresh identity). Manual /compact on the same
		// session keeps its tail; its summary wrapper is still sanitized.
		let omitTail = false;
		try {
			const branch = ctx.sessionManager.getBranch?.() ?? [];
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i] as { type?: string; firstKeptEntryId?: unknown };
				if (entry.type === "compaction") {
					omitTail = isSummaryOnlyKeptId(entry.firstKeptEntryId);
					break;
				}
			}
		} catch {
			/* Fall back to sanitizing wrapper only. */
		}
		let messages = sanitizeSummaryMessages(event.messages, state.referenceFiles, omitTail);
		if (state.redactContext) {
			messages = state.excludeAuthHeaders
				? excludeAuthHeaderContext(messages).messages
				: redactContextMessages(messages);
			if (state.omitToolResults) {
				const omitted = omitToolResultsForAttempt(messages, 1, state.omitToolResultIds);
				state.omitToolResultIds = omitted.omittedIds;
				messages = omitted.messages;
			}
		}
		state.outboundContext = messages;
		return messages === event.messages ? undefined : { messages };
	});

	// Track the actual remote session accounting: only successful agent-loop
	// responses count, and the counter follows the current identity.
	pi.on("after_provider_response", (event, ctx) => {
		const state = states.get(ctx.sessionManager);
		if (!state || state.mode === "off" || event.status < 200 || event.status >= 300) return;
		state.calls += 1;
		updateFooter(ctx, state);
	});

	pi.on("message_end", (event, ctx) => {
		const manager = ctx.sessionManager;
		const state = states.get(manager);
		const message = event.message;
		if (message.role !== "assistant") return undefined;
		const limit = matchSessionLimit(message);
		// Without content cleanup, kun-retry must not blindly resend a prohibited snippet.
		if (limit === "auth-header-block" && (!state || state.mode === "off")) {
			const reason = "触发认证头代码拦截但自动接续未开启，请手动排除相关文件或片段";
			return ctx.signal?.aborted ? reportStop(ctx, reason) : stop(ctx, reason);
		}
		if (!state || state.mode === "off" || state.compacting || ctx.signal?.aborted) return undefined;
		// A 2xx header, summary or empty stream is not evidence that the task resumed.
		if (message.stopReason === "stop" || message.stopReason === "toolUse") {
			if (message.content?.some(block => block.type === "toolCall" || (block.type === "text" && block.text.trim()))) {
				clearRecoveryOutcome(state);
				setAuthHeaderRecovery(manager, false);
				updateFooter(ctx, state);
			} else if (isAuthHeaderRecovery(manager)) {
				state.pendingRecovery = undefined;
				state.consecutiveRejections += 1;
				return stop(ctx, "排除认证头代码后未收到有效回复，请手动检查相关文件或片段");
			}
			return undefined;
		}
		// One cleanup attempt only: a changed rejection type must not send the
		// same blocked task into identity rotation, compaction or another retry.
		if (isAuthHeaderRecovery(manager) && state.pendingRecovery === "retry" && message.stopReason === "error") {
			state.pendingRecovery = undefined;
			state.consecutiveRejections += 1;
			return stop(ctx, "排除认证头代码后仍被网关拒绝，请手动排除相关文件或片段");
		}
		if (!limit) return undefined;
		const pending = state.pendingRecovery;
		if (pending) {
			state.pendingRecovery = undefined;
			state.consecutiveRejections += 1;
		}
		// An immediate repeat after a follow-up would summarize the same task again.
		if (pending === limit) {
			return stop(ctx, `接续后未收到有效回复，再次触发 ${LIMIT_LABEL[limit]}，请按网关提示新开会话`);
		}
		if (state.recoveryAttempts >= config.maxContinuations) {
			return stop(ctx, `本次恢复的接续预算已用尽（${state.recoveryAttempts}/${config.maxContinuations}），期间未收到有效回复，当前错误：${LIMIT_LABEL[limit]}`);
		}

		if (limit === "auth-header-block") return handleAuthHeaderBlock(ctx, state, message);
		if (limit === "credential-block") return handleCredentialBlock(ctx, state, message);

		if (limit === "session-stopped") {
			// The remote session itself is stopped. Do NOT resend unchanged tool outputs:
			// rotate identity, progressively omit recent toolResult batches on outbound
			// copies, apply credential redaction, and tell the model not to re-read them.
			const retry = nativeRetryStatus(pi);
			if (retry !== "enabled") {
				state.redactContext = true;
				state.omitToolResults = true;
				return stop(ctx, retry === "unreadable" ? "无法读取 Pi 原生重试设置" : "会话被网关停止，且 Pi 原生重试已关闭或次数为零（已开启出站清理）", "error");
			}
			const rotation = rotateRemoteIdentity(manager);
			if (!rotation.rotated) return stop(ctx, `会话被网关停止且无法更换远端会话标识：${rotation.reason}`, "error");
			resetInterjection(state);
			const attempt = state.recoveryAttempts + 1;
			// Compute exclusions against the last clean (pre-omission) context snapshot.
			const omitted = omitToolResultsForAttempt(state.outboundContext ?? [], attempt, state.omitToolResultIds);
			state.omitToolResultIds = omitted.omittedIds;
			state.omitToolResults = true;
			state.redactContext = true;
			state.continuations += 1;
			state.recoveryAttempts = attempt;
			state.calls = 0;
			updateFooter(ctx, state);
			notify(ctx, `远端会话已被网关停止：已换新远端标识，在出站副本中累计排除 ${omitted.omittedTotal} 条近期工具输出并做脱敏（占位提示勿原样重读，原始历史不变），请求 Pi 原生重试（本次恢复第 ${attempt}/${config.maxContinuations} 次）。`);
			return retryResult(message, state);
		}

		const callsBeforeRotation = state.calls;
		const tokens = contextTokens(ctx);
		const shouldCompact = limit !== "call-limit"
			|| callsBeforeRotation >= config.callLimit
			|| (tokens !== null && tokens >= config.compactAtTokens);
		if (!shouldCompact) {
			const retry = nativeRetryStatus(pi);
			if (retry === "unreadable") return stop(ctx, "无法读取 Pi 原生重试设置", "error");
			if (retry === "disabled") return stop(ctx, "Pi 原生重试已关闭或重试次数为零");
		}

		if (!shouldCompact) {
			const rotation = rotateRemoteIdentity(manager);
			if (!rotation.rotated) return stop(ctx, `无法更换远端会话标识：${rotation.reason}`, "error");
			state.calls = 0;
			resetInterjection(state);
		}
		state.continuations += 1;
		state.recoveryAttempts += 1;
		state.compacting = shouldCompact;
		updateFooter(ctx, state);
		const detail = `${LIMIT_LABEL[limit]}；本次恢复第 ${state.recoveryAttempts}/${config.maxContinuations} 次，本请求累计 ${state.continuations} 次；切换前成功调用 ${callsBeforeRotation} 次，上下文 ${tokens ?? "未知"} tokens`;

		if (shouldCompact) {
			// Compaction will rotate identity on success and reset interjection state there.
			notify(ctx, `命中 ${detail}：先整理摘要并打包前序记录，完成后更换全新远端会话标识继续。`);
			return compactAndContinue(ctx, state, limit);
		}

		const result = retryResult(message, state);
		notify(ctx, `远端会话已更换（${detail}），已请求 Pi 原生重试，是否执行取决于剩余重试预算。`);
		return result;
	});

	pi.registerCommand(COMMAND, {
		description: "会话自动接续",
		getArgumentCompletions: (prefix) => {
			const input = normalizeArgs(prefix);
			const items = COMPLETIONS.filter(item => item.value.startsWith(input));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const command = normalizeArgs(args).trimEnd();
			const manager = ctx.sessionManager;
			const globalAction = /^global (on|off|status)$/.exec(command)?.[1];
			if (globalAction === "on" || globalAction === "off") {
				try {
					saveGlobal(configPath, globalAction === "on");
				} catch (error) {
					ctx.ui.notify(`session-rollover: 无法保存全局开关：${error}`, "error");
					return;
				}
			}
			let state = refresh(ctx);
			if (command === "on" || command === "off") {
				if (config.globalEnabled) {
					ctx.ui.notify("全局已启用，请先执行 /rollover global off", "warning");
					return;
				}
				state = setMode(manager, command === "on" ? "session" : "off");
				updateFooter(ctx, state);
			} else if (command && command !== "status" && !globalAction) {
				ctx.ui.notify(`用法：${USAGE}`, "warning");
				return;
			}
			const status = MODE_LABEL[state.mode];
			if (command && command !== "status" && globalAction !== "status") {
				ctx.ui.notify(`接续：${status}`, "info");
				return;
			}
			const tokens = contextTokens(ctx);
			ctx.ui.notify(
				[
					`session-rollover: ${status}`,
					`本次请求累计接续 ${state.continuations} 次；当前恢复已接续 ${state.recoveryAttempts}/${config.maxContinuations} 次；接续后连续被拒 ${state.consecutiveRejections} 次`,
					`当前标识成功调用 ${state.calls}/${config.callLimit} 次`,
					`当前上下文 ${tokens ?? "未知"} tokens，压缩阈值 ${config.compactAtTokens}`,
					`防单轮插话：${config.interjection.enabled ? "开启" : "关闭"}（本标识自动插话 ${state.interjections}/${config.interjection.maxPerIdentity} 句，真人 user ${state.humanTurns} 轮）`,
					`收尾补齐：${config.backfillTurns.enabled ? "开启" : "关闭"}（目标 user≥${config.backfillTurns.minUserTurns}、含文本助手≥${config.backfillTurns.minAssistantTurns}，本轮已补 ${state.backfillRounds}/${config.backfillTurns.maxRounds}）`,
					...(state.stopReason ? [`停止原因：${state.stopReason}`] : []),
				].join("\n"),
				"info",
			);
		},
	});
}
