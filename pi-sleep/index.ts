import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const STATE_TYPE = "sleep-state";
const WAKE_TYPE = "sleep-wake";
const STATUS_KEY = "sleep";
const MAX_SECONDS = 365 * 24 * 60 * 60;
const TIMER_CHUNK_MS = 60 * 60 * 1_000;
const DEFAULT_MESSAGE = "Continue the task you were working on before sleeping.";

interface SleepState {
	id: string;
	sessionId: string;
	seconds: number;
	startedAt: number;
	wakeAt: number;
	message: string;
}

interface SavedState {
	version: 1;
	sleep: SleepState | null;
}

function readState(data: unknown, sessionId: string): SleepState | undefined {
	if (!data || typeof data !== "object") return;
	const saved = data as Partial<SavedState>;
	const state = saved.sleep;
	if (saved.version !== 1 || !state || typeof state !== "object") return;
	if (
		typeof state.id !== "string" ||
		state.sessionId !== sessionId ||
		!Number.isFinite(state.seconds) || state.seconds < 0.001 || state.seconds > MAX_SECONDS ||
		!Number.isSafeInteger(state.startedAt) || state.startedAt < 0 ||
		!Number.isSafeInteger(state.wakeAt) ||
		state.wakeAt !== state.startedAt + Math.ceil(state.seconds * 1_000) ||
		typeof state.message !== "string" || state.message.length > 4_000
	) return;
	return { ...state };
}

export default function sleepExtension(pi: ExtensionAPI) {
	let pending: SleepState | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let sessionCtx: ExtensionContext | undefined;

	function clearTimer(): void {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	}

	function showStatus(): void {
		if (!sessionCtx?.hasUI) return;
		sessionCtx.ui.setStatus(STATUS_KEY, pending ? `💤 sleep → ${new Date(pending.wakeAt).toLocaleString()}` : undefined);
	}

	function persist(state: SleepState | undefined): void {
		pi.appendEntry<SavedState>(STATE_TYPE, { version: 1, sleep: state ?? null });
	}

	function cancel(): boolean {
		if (!pending) return false;
		persist(undefined);
		clearTimer();
		pending = undefined;
		showStatus();
		return true;
	}

	function wake(early = false): boolean {
		const ctx = sessionCtx;
		const state = pending;
		// Leave an overdue sleep pending until agent_settled. Queuing it while busy
		// would make /sleep cancel unable to retract the already queued message.
		if (!ctx || !state || !ctx.isIdle()) return false;
		if (ctx.sessionManager.getSessionId() !== state.sessionId) return false;
		if (!early && Date.now() < state.wakeAt) return false;

		// Consume before dispatch so a reload cannot send the same wake twice.
		cancel();
		pi.sendMessage(
			{
				customType: WAKE_TYPE,
				content: [
					early ? "[Sleep interrupted: wake requested]" : "[Sleep finished: scheduled wake-up]",
					`Requested: ${state.seconds}s. Elapsed: ${Math.max(0, Date.now() - state.startedAt) / 1_000}s.`,
					`Scheduled wake: ${new Date(state.wakeAt).toISOString()}.`,
					state.message,
				].join("\n"),
				display: true,
				details: { ...state, wokeAt: Date.now(), early },
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		return true;
	}

	function armTimer(): void {
		clearTimer();
		const state = pending;
		if (!state) return;
		// Chunk long delays to avoid Node's ~24.8 day setTimeout overflow.
		timer = setTimeout(() => {
			timer = undefined;
			if (pending !== state || !sessionCtx) return;
			try {
				if (Date.now() < state.wakeAt) armTimer();
				else wake();
			} catch (error) {
				if (sessionCtx.hasUI) sessionCtx.ui.notify(`Sleep 唤醒失败：${String(error)}`, "error");
			}
		}, Math.min(TIMER_CHUNK_MS, Math.max(0, state.wakeAt - Date.now())));
		timer.unref?.();
	}

	pi.registerTool({
		name: "sleep",
		label: "Sleep",
		exposure: "model-only",
		executionMode: "sequential",
		annotations: { destructiveHint: false, openWorldHint: false },
		description:
			"End the current agent run and wake automatically after the given seconds (0.001 to 31536000). " +
			"The timer runs in the background; no tool call stays open. Optionally specify what to do on waking. " +
			"Call sleep alone as the final tool call in a response. A new user message cancels the sleep. " +
			"Requires a running TUI/RPC session; unavailable in print/JSON mode.",
		promptSnippet: "Pause the agent and automatically resume after a specified number of seconds",
		promptGuidelines: [
			"Use sleep when you need to wait before continuing a task. Include the continuation task in sleep.message.",
			"Call sleep as the only tool call in its response, directly (not through another tool). It ends the run; the scheduled wake starts a new run.",
		],
		parameters: Type.Object({
			seconds: Type.Number({ minimum: 0.001, maximum: MAX_SECONDS, description: "How many seconds to sleep; fractional seconds are supported." }),
			message: Type.Optional(Type.String({ maxLength: 4_000, description: "Task or reminder to deliver to yourself when waking." })),
		}),
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			if (ctx.mode === "print" || ctx.mode === "json") {
				throw new Error("sleep needs a running TUI/RPC session. Print/JSON mode exits when the run ends.");
			}
			if (!Number.isFinite(params.seconds) || params.seconds < 0.001 || params.seconds > MAX_SECONDS) {
				throw new Error(`seconds must be between 0.001 and ${MAX_SECONDS}.`);
			}
			if (params.message !== undefined && (typeof params.message !== "string" || params.message.length > 4_000)) {
				throw new Error("message must be a string of at most 4000 characters.");
			}
			// terminate only ends a batch when ALL results terminate. Reject mixed
			// batches rather than claiming to sleep while other tools keep it running.
			const branch = ctx.sessionManager.getBranch();
			const assistant = [...branch].reverse().find((entry) => entry.type === "message" && entry.message.role === "assistant");
			if (assistant?.type === "message" && assistant.message.role === "assistant") {
				const calls = assistant.message.content.filter((part) => part.type === "toolCall");
				if (calls.length !== 1 || calls[0]?.id !== toolCallId || calls[0]?.name !== "sleep") {
					throw new Error("Call sleep alone, as the only tool call in a new response.");
				}
			}

			const startedAt = Date.now();
			const state: SleepState = {
				id: toolCallId,
				sessionId: ctx.sessionManager.getSessionId(),
				seconds: params.seconds,
				startedAt,
				wakeAt: startedAt + Math.ceil(params.seconds * 1_000),
				message: params.message?.trim() || DEFAULT_MESSAGE,
			};
			persist(state);
			sessionCtx = ctx;
			pending = state;
			armTimer();
			showStatus();
			return {
				content: [{ type: "text", text: `Sleeping for ${state.seconds}s; automatic wake at ${new Date(state.wakeAt).toISOString()}.\nOn waking: ${state.message}\n/sleep status · /sleep cancel · /sleep wake` }],
				details: state,
				terminate: true,
			};
		},
	});

	pi.registerCommand("sleep", {
		description: "查看或控制 agent 的 sleep：/sleep status | cancel | wake",
		handler: async (args, ctx) => {
			sessionCtx = ctx;
			const action = args.trim().toLowerCase() || "status";
			let text: string;
			if (action === "cancel" || action === "stop") {
				text = cancel() ? "已取消 sleep，不会自动唤醒。" : "当前没有待唤醒的 sleep。";
			} else if (action === "wake") {
				text = !pending ? "当前没有待唤醒的 sleep。"
					: wake(true) ? "已提前唤醒 agent。" : "Agent 正忙；请在当前任务结束后重试，或使用 /sleep cancel。";
			} else if (action === "status") {
				text = pending
					? `Sleep：${Math.max(0, Math.ceil((pending.wakeAt - Date.now()) / 1_000))} 秒后唤醒（${new Date(pending.wakeAt).toLocaleString()}）\n醒来后：${pending.message}`
					: "当前没有待唤醒的 sleep。";
			} else {
				text = "/sleep status：查看倒计时\n/sleep cancel：取消唤醒\n/sleep wake：提前唤醒\n让 agent 调用 sleep({ seconds: 60, message: \"继续任务\" }) 来开始等待。";
			}
			if (ctx.hasUI) ctx.ui.notify(text, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		clearTimer();
		sessionCtx = ctx;
		pending = undefined;
		// Only the active branch owns a timer. A fork gets a different session ID.
		const entry = [...ctx.sessionManager.getBranch()].reverse().find((entry) => entry.type === "custom" && entry.customType === STATE_TYPE);
		if (entry?.type === "custom" && ctx.mode !== "print" && ctx.mode !== "json") {
			pending = readState(entry.data, ctx.sessionManager.getSessionId());
		}
		if (pending) armTimer();
		showStatus();
	});

	pi.on("input", (event) => {
		if (event.source !== "extension") cancel();
	});
	pi.on("before_agent_start", (event) => {
		// Also covers queued user messages and other extensions starting work.
		if (event.messageType !== "custom" || event.message.customType !== WAKE_TYPE) cancel();
	});
	pi.on("agent_settled", (event, ctx) => {
		sessionCtx = ctx;
		if (event.aborted) cancel();
		else if (pending && Date.now() >= pending.wakeAt) wake();
	});
	pi.on("session_tree", (_event, ctx) => {
		// Navigating history is a change of intent; don't resurrect old sleeps.
		clearTimer();
		pending = undefined;
		sessionCtx = ctx;
		persist(undefined);
		showStatus();
	});
	pi.on("session_shutdown", () => {
		clearTimer();
		pending = undefined;
		showStatus();
		sessionCtx = undefined;
		// Keep the persisted deadline for /reload and resuming this same session.
	});
}
