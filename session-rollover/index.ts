/**
 * session-rollover — 按 Pi 会话管理自动接续，默认关闭。
 * 会话上限和凭据拦截共用接续预算，但只有前者会轮换标识或压缩。详见 README.md。
 */

import type { ExtensionAPI, ExtensionContext, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import {
	markSessionLimit,
	matchSessionLimit,
	redactContextMessages,
	SESSION_LIMIT_TOGGLE,
	withRetryHint,
	type SessionLimitKind,
	type SessionLimitToggle,
} from "../shared/session-limit.ts";
import { DEFAULT_CONFIG, loadConfig, resolveConfigPath, saveGlobal } from "./config.ts";
import { rotateRemoteIdentity } from "./service.ts";

const COMMAND = "rollover";
// Pi refuses to summarize when no older history is left. That is not a failure to recover from.
const NOTHING_TO_COMPACT = /^(?:Nothing to compact|Already compacted)/;
const LIMIT_LABEL: Record<Exclude<SessionLimitKind, "credential-block" | "session-stopped">, string> = {
	"call-limit": "100 次调用上限",
	"context-limit": "250K 上下文上限",
	"round-limit": "100 轮上限",
	"manual-limit": "会话上限",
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
	/** 接续次数；用户发新消息时清零。 */
	continuations: number;
	/** 压缩进行中；期间不再响应新的上限错误。 */
	compacting: boolean;
	/** 本轮的出站上下文脱敏；新的非扩展输入会清除该标志。 */
	redactContext: boolean;
	/** 上次成功显示的页脚，避免每轮重复刷新。 */
	footer?: string;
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

function retryResult(message: AssistantMessage) {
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
			: `↻${scope} ${state.continuations}/${config.maxContinuations} ${state.calls}/${config.callLimit}${state.compacting ? " 压缩中" : ""}`;
		if (footer === state.footer) return;
		try {
			ctx.ui.setStatus(COMMAND, footer);
			state.footer = footer;
		} catch {
			/* A stale UI must never interrupt recovery. */
		}
	}

	function setMode(manager: object, mode: SessionMode): SessionState {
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
				mode, calls: 0, continuations: 0, compacting: false,
				redactContext: previous?.redactContext ?? false,
				footer: previous?.footer,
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

	// Returning the unmodified error alone still permits Pi to retry a 429/5xx.
	// Abort the current run only, before auto-retry, without editing the transcript.
	function stop(ctx: ExtensionContext, reason: string, level: "warning" | "error" = "warning"): void {
		ctx.abort();
		notify(ctx, `${reason}，已停止自动接续。`, level);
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
		updateFooter(ctx, state);
		const result = retryResult(message);
		notify(ctx, `触发密钥/凭据拦截，不更换会话标识，将在本次原生重试中对上下文脱敏（第 ${state.continuations}/${config.maxContinuations} 次）；请同步修改源文件或测试中的类密钥字面量。`);
		return result;
	}

	function compactAndContinue(ctx: ExtensionContext, state: SessionState): void {
		const manager = ctx.sessionManager;
		function finish(error?: Error): void {
			if (states.get(manager) !== state || !state.compacting) return;
			state.compacting = false;
			// Another process may have disabled rollover or changed the prompt while waiting.
			if (refresh(ctx) !== state) return;
			if (error && !NOTHING_TO_COMPACT.test(error.message)) {
				notify(ctx, `压缩未完成（${error.message}），已停止自动接续。`, "warning");
				return;
			}
			notify(ctx, error ? "没有可压缩的历史，已直接接续中断的任务。" : "压缩完成，接续中断的任务。");
			pi.sendUserMessage(config.continuePrompt, { deliverAs: "followUp", expandPromptTemplates: false });
		}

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
		if (state.continuations >= config.maxContinuations) {
			return stop(ctx, limit === "credential-block"
				? `已连续 ${state.continuations} 次脱敏后仍被密钥/凭据规则拦截`
				: `已连续 ${state.continuations} 次更换远端会话仍收到上限错误`);
		}

		if (limit === "credential-block") return handleCredentialBlock(ctx, state, message);

		if (limit === "session-stopped") {
			// The remote session id itself was stopped by the gateway (often after
			// repeated credential blocks). Rotating the remote identity gives it a
			// fresh session; redacting outbound context prevents a lingering literal
			// from immediately re-triggering. No compaction: keep context intact.
			const retry = nativeRetryStatus(pi);
			state.redactContext = true;
			if (retry !== "enabled") {
				return stop(ctx, retry === "unreadable" ? "无法读取 Pi 原生重试设置" : "会话被网关停止，且 Pi 原生重试已关闭或次数为零（已开启出站脱敏）", "error");
			}
			const rotation = rotateRemoteIdentity(manager);
			if (!rotation.rotated) return stop(ctx, `会话被网关停止且无法更换远端会话标识：${rotation.reason}`, "error");
			state.continuations += 1;
			state.calls = 0;
			updateFooter(ctx, state);
			notify(ctx, `远端会话已被网关停止，已更换新的远端会话标识并开启出站上下文脱敏，请求 Pi 原生重试（第 ${state.continuations}/${config.maxContinuations} 次）。`);
			return retryResult(message);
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

		const rotation = rotateRemoteIdentity(manager);
		if (!rotation.rotated) return stop(ctx, `无法更换远端会话标识：${rotation.reason}`, "error");
		state.continuations += 1;
		state.calls = 0;
		state.compacting = shouldCompact;
		updateFooter(ctx, state);
		const detail = `${LIMIT_LABEL[limit]}；第 ${state.continuations} 次；切换前成功调用 ${callsBeforeRotation} 次，上下文 ${tokens ?? "未知"} tokens`;

		if (shouldCompact) {
			notify(ctx, `远端会话已更换（${detail}），先压缩上下文再继续。`);
			return compactAndContinue(ctx, state);
		}

		const result = retryResult(message);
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
					`本轮已接续 ${state.continuations}/${config.maxContinuations} 次；当前标识成功调用 ${state.calls}/${config.callLimit} 次`,
					`当前上下文 ${tokens ?? "未知"} tokens，压缩阈值 ${config.compactAtTokens}`,
				].join("\n"),
				"info",
			);
		},
	});
}
