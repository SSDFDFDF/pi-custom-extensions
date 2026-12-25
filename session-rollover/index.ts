/**
 * session-rollover — jcpx-tmp 会话上限错误的自动接续
 *
 * 网关用两句 HTTP 400 表示“这个远端会话不能再用了”（见 ../shared/session-limit.ts）：
 *   1. 本会话累计调用已达 100 次上限
 *   2. 当前会话上下文已接近 250K 上限
 *
 * 命中后的动作（每个 Pi 会话独立）：
 *
 *   message_end（命中，且本会话已 /rollover on）
 *     ├─ 先轮换远端会话标识：让 client-mimic 换一套全新的、彼此独立的 root 标识
 *     │  （session/thread/window/claude/device 全部重新生成，不继承父会话），
 *     │  profile 与会话配置不变。轮换在压缩之前完成，所以压缩请求本身也用新标识，
 *     │  不会和已经过长的旧远端会话并在一起。
 *     ├─ 需要压缩（上下文上限，或本地确认调用数/上下文已到阈值）：
 *     │    ctx.compact()（内部先 abort 当前运行）→ 真实摘要压缩 → 完成后发接续语。
 *     │    压缩失败或被取消则停止，不接续。
 *     └─ 不需要压缩：把原错误改成“已轮换，请重试一次”，交给 Pi 原生重试；
 *          失败的那次尝试由 Pi 自己从上下文里剔除，等于从中断处继续。
 *
 * 默认关闭。只有 `/rollover on` 之后才生效；`/rollover off`、`/reload`、切换会话
 * 都会立即失效。不新开 Pi 会话，不安装请求中间件，不接管压缩实现。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
	markSessionLimit,
	matchSessionLimit,
	SESSION_LIMIT_TOGGLE,
	withRetryHint,
	type SessionLimitToggle,
} from "../shared/session-limit.ts";

const COMMAND = "rollover";
const REGISTRY_KEY = Symbol.for("pi.client-mimic.rewrite-service-registry");
const SERVICE_VERSION = 1;

interface RolloverConfig {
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
	callLimit: 100,
	compactAtTokens: 240_000,
	maxContinuations: 3,
	continuePrompt:
		"（系统提示：远端会话已更换，此前本会话的全部消息与上下文均完整保留。请从中断处继续当前任务，不要重复已经完成的步骤，也不要重新开头。）",
	notify: true,
};

function positiveInt(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}

/** Read-only: a missing or broken file falls back to defaults, nothing is written. */
function loadConfig(): RolloverConfig {
	try {
		const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
		const path = join(dir, "session-rollover.config.json");
		if (!existsSync(path)) return { ...DEFAULT_CONFIG };
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RolloverConfig>;
		return {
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
function rotateRemoteIdentity(piSessionId: string): RotateOutcome {
	try {
		const holder = globalThis as Record<symbol, unknown>;
		if (!(REGISTRY_KEY in holder)) return { rotated: false, reason: "client-mimic 未安装或未发布服务" };
		const registry = holder[REGISTRY_KEY];
		if (!(registry instanceof Map)) return { rotated: false, reason: "client-mimic 服务注册表不可用" };
		const service = registry.get(piSessionId) as
			| { version?: unknown; rotateSessionIdentity?: () => RotateOutcome }
			| undefined;
		if (!service || service.version !== SERVICE_VERSION) return { rotated: false, reason: "client-mimic 服务版本不兼容" };
		if (typeof service.rotateSessionIdentity !== "function") {
			return { rotated: false, reason: "client-mimic 版本过旧，不支持轮换会话标识（请 /reload）" };
		}
		const outcome = service.rotateSessionIdentity();
		if (!outcome?.rotated) return { rotated: false, reason: outcome?.reason ?? "轮换未生效" };
		return { rotated: true };
	} catch (error) {
		return { rotated: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

interface SessionState {
	enabled: boolean;
	/** 当前远端标识下成功的对话调用数；轮换后清零。 */
	calls: number;
	/** 接续次数；用户发新消息时清零。 */
	continuations: number;
	/** 压缩进行中；期间不再响应新的上限错误。 */
	compacting: boolean;
}

export default function sessionRollover(pi: ExtensionAPI): void {
	let cfg = loadConfig();
	const states = new WeakMap<object, SessionState>();

	function stateOf(manager: object): SessionState {
		let state = states.get(manager);
		if (!state) {
			state = { enabled: false, calls: 0, continuations: 0, compacting: false };
			states.set(manager, state);
		}
		return state;
	}

	function setEnabled(manager: object, on: boolean): void {
		const state = stateOf(manager);
		if (state.enabled === on) return;
		state.enabled = on;
		state.calls = 0;
		state.continuations = 0;
		state.compacting = false;
		// No error text, credentials or request content on the event bus.
		pi.events.emit(SESSION_LIMIT_TOGGLE, { manager, enabled: on } satisfies SessionLimitToggle);
	}

	function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
		if (!cfg.notify || !ctx.hasUI) return;
		try {
			ctx.ui.notify(`session-rollover: ${text}`, level);
		} catch {
			/* A stale UI must never interrupt recovery. */
		}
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
		cfg = loadConfig();
		// Always off until the user opts in for this conversation.
		setEnabled(ctx.sessionManager, false);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		// Publish the off state first: a manager reused by a replacement session
		// must not keep kun-retry's guard from the previous owner.
		setEnabled(ctx.sessionManager, false);
		states.delete(ctx.sessionManager);
	});

	// A new user request starts a fresh continuation budget.
	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return;
		stateOf(ctx.sessionManager).continuations = 0;
	});

	// Track the actual remote session accounting: only successful agent-loop
	// responses count, and the counter follows the current identity.
	pi.on("after_provider_response", (event, ctx) => {
		const state = states.get(ctx.sessionManager);
		if (!state?.enabled || event.status < 200 || event.status >= 300) return;
		state.calls += 1;
	});

	pi.on("message_end", (event, ctx) => {
		const state = states.get(ctx.sessionManager);
		if (!state?.enabled || state.compacting) return undefined;
		const message = event.message;
		if (message.role !== "assistant" || ctx.signal?.aborted) return undefined;
		const limit = matchSessionLimit(message);
		if (!limit) return undefined;

		if (state.continuations >= cfg.maxContinuations) {
			notify(ctx, `已连续 ${state.continuations} 次更换远端会话仍收到上限错误，停止自动接续。`, "warning");
			return undefined;
		}

		// Rotate before anything else, so compaction and the next request both use
		// the fresh identity instead of merging into the exhausted remote session.
		const rotation = rotateRemoteIdentity(ctx.sessionManager.getSessionId());
		if (!rotation.rotated) {
			notify(ctx, `无法更换远端会话标识：${rotation.reason}。已停止自动接续。`, "error");
			return undefined;
		}
		state.continuations += 1;
		const callsBeforeRotation = state.calls;
		state.calls = 0;

		const tokens = contextTokens(ctx);
		const reached = limit === "context-limit"
			|| callsBeforeRotation >= cfg.callLimit
			|| (tokens !== null && tokens >= cfg.compactAtTokens);
		const detail = `第 ${state.continuations} 次；切换前成功调用 ${callsBeforeRotation} 次，上下文 ${tokens ?? "未知"} tokens`;

		if (!reached) {
			// One native Pi retry: the failed attempt is omitted from the projection,
			// so the model continues from the interruption with the new identity.
			const next = { ...message, errorMessage: withRetryHint(String(message.errorMessage ?? "")) };
			// Pi copies the replacement into the original object; mark both.
			markSessionLimit(message, next);
			notify(ctx, `远端会话已更换（${detail}），继续当前任务。`);
			return { message: next };
		}

		state.compacting = true;
		notify(ctx, `远端会话已更换（${detail}），先压缩上下文再继续。`);
		ctx.compact({
			onComplete: () => {
				state.compacting = false;
				notify(ctx, "压缩完成，接续中断的任务。");
				pi.sendUserMessage(cfg.continuePrompt, { deliverAs: "followUp", expandPromptTemplates: false });
			},
			onError: (error) => {
				state.compacting = false;
				notify(ctx, `压缩未完成（${error.message}），已停止自动接续。`, "warning");
			},
		});
		return undefined;
	});

	pi.registerCommand(COMMAND, {
		description: "jcpx-tmp 会话上限自动接续：/rollover on | off | status（仅当前会话，默认关闭）",
		handler: async (args, ctx) => {
			const command = args.trim().toLowerCase();
			const state = stateOf(ctx.sessionManager);
			if (command === "on" || command === "off") setEnabled(ctx.sessionManager, command === "on");
			else if (command && command !== "status") {
				ctx.ui.notify("用法：/rollover on | off | status", "warning");
				return;
			}
			const tokens = contextTokens(ctx);
			ctx.ui.notify(
				[
					`session-rollover: ${state.enabled ? "已启用" : "已关闭"}（仅当前会话）`,
					`本轮已接续 ${state.continuations}/${cfg.maxContinuations} 次；当前标识成功调用 ${state.calls}/${cfg.callLimit} 次`,
					`当前上下文 ${tokens ?? "未知"} tokens，压缩阈值 ${cfg.compactAtTokens}`,
				].join("\n"),
				"info",
			);
		},
	});
}
