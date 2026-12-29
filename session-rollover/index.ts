/**
 * session-rollover — 会话上限错误的自动接续（不限端点和 provider）
 *
 * 所有识别到的会话上限都走同一套自动接续（见 ../shared/session-limit.ts）：
 *   1. 本会话累计调用已达 100 次上限
 *   2. 当前会话上下文已接近 250K 上限
 *   3. 当前会话已达 100 轮上限
 *   4. 以上文案的空格、标点、措辞变体
 *
 * 命中后的动作（每个 Pi 会话独立）：
 *
 *   message_end（命中，且已在当前会话或全局启用）
 *     ├─ 先轮换远端会话标识：让 client-mimic 换一套全新的、彼此独立的 root 标识
 *     │  （session/thread/window/claude/device 全部重新生成，不继承父会话），
 *     │  profile 与会话配置不变。轮换在压缩之前完成，所以压缩请求本身也用新标识，
 *     │  不会和已经过长的旧远端会话并在一起。
 *     ├─ 需要压缩（上下文上限、100 轮上限、正则变体，或本地确认调用数/上下文已到阈值）：
 *     │    ctx.compact()（内部先 abort 当前运行）→ 真实摘要压缩 → 完成后发接续语。
 *     │    压缩失败或被取消则停止，不接续；Pi 没有可压缩的历史时直接接续。
 *     └─ 不需要压缩：把原错误改成“已轮换，请重试一次”，交给 Pi 原生重试；
 *          失败的那次尝试由 Pi 自己从上下文里剔除，等于从中断处继续。
 *
 * 默认关闭。`/rollover on` 仅当前会话有效，`/rollover global on` 持久启用所有加载
 * 本扩展的会话。不新开 Pi 会话，不安装请求中间件，不接管压缩实现。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import {
	markSessionLimit,
	matchSessionLimit,
	redactContextMessages,
	SESSION_LIMIT_TOGGLE,
	withRetryHint,
	type SessionLimitToggle,
} from "../shared/session-limit.ts";

const COMMAND = "rollover";
// Pi refuses to summarize when no older history is left. That is not a failure to recover from.
const NOTHING_TO_COMPACT = /^(?:Nothing to compact|Already compacted)/;
type SessionLimit = NonNullable<ReturnType<typeof matchSessionLimit>>;
const LIMIT_LABEL: Record<SessionLimit, string> = {
	"call-limit": "100 次调用上限",
	"context-limit": "250K 上下文上限",
	"round-limit": "100 轮上限",
	"manual-limit": "会话上限",
	"credential-block": "密钥/凭据拦截",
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
const REGISTRY_KEY = Symbol.for("pi.client-mimic.rewrite-service-registry");
const SERVICE_VERSION = 1;

function normalizeArgs(args: string): string {
	return args.trimStart().toLowerCase().replace(/\s+/g, " ");
}

interface RolloverConfig {
	globalEnabled: boolean;
	/** 远端声明的调用上限；本地确认达到后，命中错误时先压缩再接续。 */
	callLimit: number;
	/** 本地估算达到该 token 数时，命中上限错误后先压缩再接续。 */
	compactAtTokens: number;
	/** 同一次用户请求内最多接续几次；达到后停止，不再交给无限重试。 */
	maxContinuations: number;
	/** 压缩完成后发给模型的接续语。 */
	continuePrompt: string;
	/** 是否在 UI 上提示每一次轮换。 */
	notify: boolean;
}

const DEFAULT_CONFIG: RolloverConfig = {
	globalEnabled: false,
	callLimit: 100,
	compactAtTokens: 240_000,
	maxContinuations: 3,
	continuePrompt:
		"提示：此前本会话的全部消息与上下文均完整保留。请从中断处继续当前任务，不要重复已经完成的步骤，也不要重新开头。",
	notify: true,
};

function positiveInt(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}

function readConfig(path: string): Record<string, unknown> {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const raw = JSON.parse(text);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("配置应为 JSON 对象");
	return raw;
}

// Only explicit global commands write. Preserve unknown fields and never replace a broken file.
function saveGlobal(path: string, enabled: boolean): void {
	const raw = readConfig(path);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify({ ...raw, globalEnabled: enabled }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

function loadConfig(path: string): RolloverConfig {
	try {
		const raw = readConfig(path);
		return {
			globalEnabled: raw.globalEnabled === true,
			callLimit: positiveInt(raw.callLimit, DEFAULT_CONFIG.callLimit),
			compactAtTokens: positiveInt(raw.compactAtTokens, DEFAULT_CONFIG.compactAtTokens),
			maxContinuations: positiveInt(raw.maxContinuations, DEFAULT_CONFIG.maxContinuations),
			continuePrompt: typeof raw.continuePrompt === "string" && raw.continuePrompt.trim()
				? raw.continuePrompt
				: DEFAULT_CONFIG.continuePrompt,
			notify: typeof raw.notify === "boolean" ? raw.notify : DEFAULT_CONFIG.notify,
		};
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

interface RotateOutcome {
	rotated: boolean;
	reason?: string;
}

/**
 * Ask this conversation's client-mimic service for a fresh independent identity.
 * Resolved structurally through the published registry, so client-mimic may be
 * absent, disabled, reloaded, or loaded in any order.
 */
function rotateRemoteIdentity(manager: ExtensionContext["sessionManager"]): RotateOutcome {
	try {
		const holder = globalThis as Record<symbol, unknown>;
		if (!(REGISTRY_KEY in holder)) return { rotated: false, reason: "client-mimic 未安装或未发布服务" };
		const registry = holder[REGISTRY_KEY];
		if (!(registry instanceof Map)) return { rotated: false, reason: "client-mimic 服务注册表不可用" };
		const service = registry.get(manager.getSessionId()) as {
			version?: unknown;
			activeProfile?: () => string | null;
			ownsSession?: (owner: object) => boolean;
			rotateSessionIdentity?: (owner: object) => RotateOutcome;
		} | undefined;
		if (!service || service.version !== SERVICE_VERSION) return { rotated: false, reason: "client-mimic 服务版本不兼容" };
		if (typeof service.rotateSessionIdentity !== "function" || typeof service.ownsSession !== "function"
			|| typeof service.activeProfile !== "function") {
			return { rotated: false, reason: "client-mimic 版本过旧，无法核实会话归属（请 /reload）" };
		}
		if (!service.ownsSession(manager)) return { rotated: false, reason: "client-mimic 服务不属于当前会话实例" };
		if (!service.activeProfile()) return { rotated: false, reason: "client-mimic 未启用有效的 profile" };
		const outcome = service.rotateSessionIdentity(manager);
		if (!outcome?.rotated) return { rotated: false, reason: outcome?.reason ?? "轮换未生效" };
		return { rotated: true };
	} catch (error) {
		return { rotated: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

interface SessionState {
	mode: "off" | "session" | "global";
	/** 当前远端标识下成功的对话调用数；轮换后清零。 */
	calls: number;
	/** 接续次数；用户发新消息时清零。 */
	continuations: number;
	/** 压缩进行中；期间不再响应新的上限错误。 */
	compacting: boolean;
	/** 命中密钥拦截后：下次出站模型请求前对上下文中的类密钥字面量做正则脱敏。 */
	redactContext: boolean;
	/** 上次成功显示的页脚，避免每轮重复刷新。 */
	footer?: string;
}

export default function sessionRollover(pi: ExtensionAPI): void {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const path = join(dir, "session-rollover.config.json");
	let cfg = DEFAULT_CONFIG;
	const states = new WeakMap<object, SessionState>();

	function updateFooter(ctx: ExtensionContext, state: SessionState): void {
		if (!ctx.hasUI) return;
		const scope = state.mode === "global" ? "G" : "S";
		const text = state.mode === "off" ? undefined
			: `↻${scope} ${state.continuations}/${cfg.maxContinuations} ${state.calls}/${cfg.callLimit}${state.compacting ? " 压缩中" : ""}`;
		if (text === state.footer) return;
		try {
			ctx.ui.setStatus(COMMAND, text);
			state.footer = text;
		} catch {
			/* A stale UI must never interrupt recovery. */
		}
	}

	function setMode(manager: object, mode: SessionState["mode"]): SessionState {
		const previous = states.get(manager);
		const enabled = mode !== "off";
		if (previous?.mode === mode) return previous;
		// A scope change must reach subscribers without resetting an active budget.
		const state = previous && enabled && previous.mode !== "off"
			? previous : { mode, calls: 0, continuations: 0, compacting: false, redactContext: previous?.redactContext ?? false, footer: previous?.footer };
		state.mode = mode;
		states.set(manager, state);
		if (previous || enabled) {
			pi.events.emit(SESSION_LIMIT_TOGGLE, { manager, enabled, globalEnabled: mode === "global" } satisfies SessionLimitToggle);
		}
		return state;
	}

	function refresh(ctx: ExtensionContext): SessionState {
		cfg = loadConfig(path);
		const local = states.get(ctx.sessionManager)?.mode === "session";
		const state = setMode(ctx.sessionManager, cfg.globalEnabled ? "global" : local ? "session" : "off");
		updateFooter(ctx, state);
		return state;
	}

	function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
		if (!cfg.notify || !ctx.hasUI) return;
		try {
			ctx.ui.notify(`session-rollover: ${text}`, level);
		} catch {
			/* A stale UI must never interrupt recovery. */
		}
	}

	// Returning the unmodified error alone still permits Pi to retry a 429/5xx.
	// Abort the current run only, before auto-retry, without editing the transcript.
	function stop(ctx: ExtensionContext, reason: string, level: "warning" | "error" = "warning"): void {
		ctx.abort();
		notify(ctx, `${reason}，已停止自动接续。`, level);
	}

	function contextTokens(ctx: ExtensionContext): number | null {
		try {
			const tokens = ctx.getContextUsage()?.tokens;
			return typeof tokens === "number" ? tokens : null;
		} catch {
			return null;
		}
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

	pi.on("session_shutdown", (_event, ctx) => {
		// Publish the off state first: a manager reused by a replacement session
		// must not keep kun-retry's guard from the previous owner.
		updateFooter(ctx, setMode(ctx.sessionManager, "off"));
		states.delete(ctx.sessionManager);
	});

	// A new user request starts a fresh continuation budget.
	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return;
		const state = states.get(ctx.sessionManager);
		if (!state) return;
		state.redactContext = false;
		if (!state.continuations) return;
		state.continuations = 0;
		updateFooter(ctx, state);
	});

	// Only active while this session's guard is on and a credential block occurred.
	// Redacts outbound context copies only; persisted history and tool pairing stay intact.
	pi.on("context", (event, ctx) => {
		const state = states.get(ctx.sessionManager);
		if (!state || state.mode === "off" || !state.redactContext) return undefined;
		const messages = redactContextMessages(event.messages);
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
		if (!state || state.mode === "off" || state.compacting) return undefined;
		const message = event.message;
		if (message.role !== "assistant" || ctx.signal?.aborted) return undefined;
		const limit = matchSessionLimit(message);
		if (!limit) return undefined;
		if (state.continuations >= cfg.maxContinuations) {
			return stop(ctx, limit === "credential-block"
				? `已连续 ${state.continuations} 次脱敏后仍被密钥/凭据规则拦截`
				: `已连续 ${state.continuations} 次更换远端会话仍收到上限错误`);
		}

		if (limit === "credential-block") {
			// Pre-forward block: changing session id or compacting cannot remove the
			// offending literal (and summarization itself would be blocked). Keep the
			// session/model/mimic identity, redact outbound context on retry.
			let retry;
			try {
				retry = pi.getSettings().retry;
			} catch {
				return stop(ctx, "无法读取 Pi 原生重试设置", "error");
			}
			if (retry?.enabled === false || (retry?.maxRetries !== undefined && retry.maxRetries < 1)) {
				state.redactContext = true;
				return stop(ctx, "触发密钥/凭据拦截且 Pi 原生重试已关闭或次数为零，下一次手动请求仍会脱敏");
			}
			state.redactContext = true;
			state.continuations += 1;
			updateFooter(ctx, state);
			const next = { ...message, errorMessage: withRetryHint(String(message.errorMessage ?? "")) };
			markSessionLimit(message, next);
			notify(ctx, `触发密钥/凭据拦截，不更换会话标识，将在本次原生重试中对上下文脱敏（第 ${state.continuations}/${cfg.maxContinuations} 次）；请同步修改源文件或测试中的类密钥字面量。`);
			return { message: next };
		}

		const callsBeforeRotation = state.calls;
		const tokens = contextTokens(ctx);
		const reached = limit !== "call-limit"
			|| callsBeforeRotation >= cfg.callLimit
			|| (tokens !== null && tokens >= cfg.compactAtTokens);
		if (!reached) {
			let retry;
			try {
				retry = pi.getSettings().retry;
			} catch {
				return stop(ctx, "无法读取 Pi 原生重试设置", "error");
			}
			if (retry?.enabled === false || (retry?.maxRetries !== undefined && retry.maxRetries < 1)) {
				return stop(ctx, "Pi 原生重试已关闭或重试次数为零");
			}
		}

		const rotation = rotateRemoteIdentity(manager);
		if (!rotation.rotated) return stop(ctx, `无法更换远端会话标识：${rotation.reason}`, "error");
		state.continuations += 1;
		state.calls = 0;
		state.compacting = reached;
		updateFooter(ctx, state);
		const detail = `${LIMIT_LABEL[limit]}；第 ${state.continuations} 次；切换前成功调用 ${callsBeforeRotation} 次，上下文 ${tokens ?? "未知"} tokens`;

		if (!reached) {
			// One native Pi retry: the failed attempt is omitted from the projection,
			// so the model continues from the interruption with the new identity.
			const next = { ...message, errorMessage: withRetryHint(String(message.errorMessage ?? "")) };
			// Pi copies the replacement into the original object; mark both.
			markSessionLimit(message, next);
			notify(ctx, `远端会话已更换（${detail}），已请求 Pi 原生重试，是否执行取决于剩余重试预算。`);
			return { message: next };
		}

		notify(ctx, `远端会话已更换（${detail}），先压缩上下文再继续。`);
		const finishCompaction = () => {
			if (states.get(manager) !== state || !state.compacting) return false;
			state.compacting = false;
			return refresh(ctx) === state;
		};
		const continueTask = (text: string) => {
			notify(ctx, text);
			pi.sendUserMessage(cfg.continuePrompt, { deliverAs: "followUp", expandPromptTemplates: false });
		};
		ctx.compact({
			onComplete: () => {
				if (finishCompaction()) continueTask("压缩完成，接续中断的任务。");
			},
			onError: (error) => {
				if (!finishCompaction()) return;
				// The identity was already rotated, so an empty history must not strand the turn.
				if (NOTHING_TO_COMPACT.test(error.message)) {
					continueTask("没有可压缩的历史，已直接接续中断的任务。");
					return;
				}
				notify(ctx, `压缩未完成（${error.message}），已停止自动接续。`, "warning");
			},
		});
		return undefined;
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
			const global = /^global (on|off|status)$/.exec(command)?.[1];
			if (global === "on" || global === "off") {
				try {
					saveGlobal(path, global === "on");
				} catch (error) {
					ctx.ui.notify(`session-rollover: 无法保存全局开关：${error}`, "error");
					return;
				}
			}
			let state = refresh(ctx);
			if (command === "on" || command === "off") {
				if (cfg.globalEnabled) {
					ctx.ui.notify("全局已启用，请先执行 /rollover global off", "warning");
					return;
				}
				state = setMode(manager, command === "on" ? "session" : "off");
				updateFooter(ctx, state);
			} else if (command && command !== "status" && !global) {
				ctx.ui.notify(`用法：${USAGE}`, "warning");
				return;
			}
			const status = state.mode === "global" ? "全局已启用" : state.mode === "session" ? "已启用（仅当前会话）" : "已关闭";
			if (command && command !== "status" && global !== "status") {
				ctx.ui.notify(`接续：${status}`, "info");
				return;
			}
			const tokens = contextTokens(ctx);
			ctx.ui.notify(
				[
					`session-rollover: ${status}`,
					`本轮已接续 ${state.continuations}/${cfg.maxContinuations} 次；当前标识成功调用 ${state.calls}/${cfg.callLimit} 次`,
					`当前上下文 ${tokens ?? "未知"} tokens，压缩阈值 ${cfg.compactAtTokens}`,
				].join("\n"),
				"info",
			);
		},
	});
}
