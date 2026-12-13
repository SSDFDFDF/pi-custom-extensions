import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { captureSessions, countReplies } from "./compaction.ts";

const COMMAND = "compact-turns";
const USAGE = "/compact-turns <正整数> | off | global <正整数> | global off | status";

function validLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function loadGlobalLimit(path: string): number | undefined {
	try {
		const { globalLimit } = JSON.parse(readFileSync(path, "utf8"));
		if (globalLimit === null || validLimit(globalLimit)) return globalLimit ?? undefined;
		throw new Error("globalLimit 应为正整数或 null");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function saveGlobalLimit(path: string, limit: number | undefined): void {
	mkdirSync(getAgentDir(), { recursive: true });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify({ globalLimit: limit ?? null })}\n`, { flag: "wx" });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

export default function compactTurns(pi: ExtensionAPI): void {
	const resolveHost = captureSessions();
	const path = join(getAgentDir(), "compact-turns.config.json");
	const logPath = join(getAgentDir(), "compact-turns.log.jsonl");
	let globalLimit: number | undefined;
	let sessionLimit: number | undefined;
	let configError: string | undefined;
	let lastAttempt: string | undefined;
	let active: {
		reason: "threshold" | "manual";
		outcome: "skipped" | "completed" | "failed" | "cancelled";
	} | undefined;
	let footer: string | undefined;

	function limit(): number | undefined {
		return configError ? undefined : globalLimit ?? sessionLimit;
	}

	function refreshGlobal(ctx: ExtensionContext): void {
		try {
			const next = loadGlobalLimit(path);
			if (next !== globalLimit || configError) lastAttempt = undefined;
			globalLimit = next;
			if (next) sessionLimit = undefined;
			configError = undefined;
		} catch (error) {
			const message = `无法读取 ${path}，轮数压缩已暂停。${error}`;
			if (ctx.hasUI && message !== configError) ctx.ui.notify(message, "warning");
			configError = message;
		}
	}

	function progress(ctx: ExtensionContext) {
		const max = limit();
		const replies = max ? countReplies(ctx.sessionManager.buildSessionProjection()) : undefined;
		const text = replies ? `模型回复 ${replies.count}/${max}` : undefined;
		if (ctx.hasUI && footer !== text) ctx.ui.setStatus(COMMAND, text);
		footer = text;
		return replies;
	}

	function autoEnabled(host: ReturnType<typeof resolveHost>): boolean {
		return host?.autoCompactionEnabled ?? pi.getSettings().compaction?.enabled ?? true;
	}

	function status(ctx: ExtensionContext): string {
		progress(ctx);
		if (configError) return configError;
		if (!limit()) return `轮数压缩已关闭。\n${USAGE}`;
		const scope = globalLimit ? "全局" : "仅本次会话";
		const host = resolveHost(ctx.sessionManager);
		const mode = !autoEnabled(host) ? "，Pi 自动压缩已关闭，轮数触发暂停"
			: host ? "" : "，当前 Pi 仅支持空闲时触发";
		return `轮数压缩（${scope}） ${footer}${active ? "，正在压缩" : ""}${mode}`;
	}

	// Pi checks its token threshold before turn_start and before settlement.
	// A successful or cancelled native operation must not cause a second attempt
	// against the very same assistant reply, even when Pi retained that reply.
	function rememberBoundary(ctx: ExtensionContext): void {
		lastAttempt = progress(ctx)?.lastId;
	}
	pi.on("session_compact", (event, ctx) => {
		if (active && event.reason === active.reason) active.outcome = "completed";
		rememberBoundary(ctx);
	});
	pi.on("session_compact_failed", (event, ctx) => {
		if (active && event.reason === active.reason) active.outcome = event.aborted ? "cancelled" : "failed";
		rememberBoundary(ctx);
	});

	async function check(ctx: ExtensionContext, boundary: "turn_start" | "agent_settled") {
		if (active || ctx.signal?.aborted) return;
		refreshGlobal(ctx);
		const max = limit();
		const replies = progress(ctx);
		if (!max || !replies?.lastId || replies.count < max || replies.lastId === lastAttempt) return;
		const host = resolveHost(ctx.sessionManager);
		if (host?.isCompacting || host?._agentRunAbortRequested || !autoEnabled(host)) return;
		if (boundary === "turn_start" && !host) return;
		if (boundary === "agent_settled" && (!ctx.isIdle() || ctx.hasPendingMessages())) return;

		lastAttempt = replies.lastId;
		active = { reason: host ? "threshold" : "manual", outcome: "skipped" };
		const log = (event: string) => {
			try {
				const record = { time: new Date().toISOString(), session: ctx.sessionManager.getSessionId(),
					boundary, count: replies.count, limit: max, event };
				appendFileSync(logPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
			} catch { /* Diagnostics must never interrupt a model request. */ }
		};
		log("trigger");
		try {
			if (host) {
				// This boolean reports queued work. Only session_compact confirms success.
				await host._runAutoCompaction("threshold", false);
			} else {
				// The public manual entry point aborts active work. Idle fallback only.
				await new Promise<void>((resolve, reject) => {
					ctx.compact({ onComplete: () => resolve(), onError: reject });
				});
				active.outcome = "completed";
			}
		} catch {
			if (active.outcome === "skipped") active.outcome = "failed";
		} finally {
			log(active.outcome);
			const outcome = active.outcome;
			active = undefined;
			const label = `compact-turns · 模型回复 ${replies.count}/${max}`;
			if (ctx.hasUI && outcome === "completed") ctx.ui.notify(`${label}，已触发 Pi 压缩。`, "info");
			if (ctx.hasUI && outcome === "skipped") ctx.ui.notify(`${label}，Pi 当前没有可压缩的历史。`, "warning");
			if (ctx.hasUI && outcome === "failed") ctx.ui.notify(`${label}，Pi 压缩失败。`, "warning");
		}
	}

	pi.on("session_start", (_event, ctx) => {
		sessionLimit = undefined;
		lastAttempt = undefined;
		refreshGlobal(ctx);
		progress(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		lastAttempt = undefined;
		refreshGlobal(ctx);
		progress(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (footer && ctx.hasUI) ctx.ui.setStatus(COMMAND, undefined);
		footer = undefined;
	});
	// Previous tool results are persisted, and Pi rebuilds the request from the
	// current projection after this hook. A final answer has no next turn_start.
	pi.on("turn_start", (_event, ctx) => check(ctx, "turn_start"));
	pi.on("agent_settled", (event, ctx) => {
		if (!event.aborted) return check(ctx, "agent_settled");
	});

	pi.registerCommand(COMMAND, {
		description: "模型回复达到 N 轮时触发 Pi 压缩（含工具调用，当前会话或全局）",
		handler: async (args, ctx) => {
			const input = args.trim().toLowerCase();
			refreshGlobal(ctx);
			if (!input || input === "status") {
				ctx.ui.notify(status(ctx), "info");
				return;
			}
			const match = /^(global\s+)?(off|\d+)$/.exec(input);
			const value = match?.[2] === "off" ? undefined : Number(match?.[2]);
			if (!match || (value !== undefined && !validLimit(value))) {
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			if (match[1]) {
				try {
					saveGlobalLimit(path, value);
				} catch (error) {
					ctx.ui.notify(`无法保存全局设置。${error}`, "error");
					return;
				}
				configError = undefined;
				globalLimit = value;
				sessionLimit = undefined;
			} else {
				if (configError || globalLimit) {
					ctx.ui.notify(`${status(ctx)}\n要单独设置此会话，请先执行 /compact-turns global off。`, "warning");
					return;
				}
				sessionLimit = value;
			}
			lastAttempt = undefined;
			ctx.ui.notify(status(ctx), "info");
		},
	});
}
