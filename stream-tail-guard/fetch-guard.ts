import { SseFramer } from "./sse.ts";
import type { SseEvent } from "./sse.ts";

export type FetchLike = typeof globalThis.fetch;
export type GuardApi = "openai-responses" | "openai-completions" | "anthropic-messages" | "google-generative-ai";

export interface GuardOutcome {
	reason: "terminal" | "tail-idle" | "eof" | "upstream-error" | "cancelled";
	terminal?: string;
	/** Diagnostic only; capped at 120 UTF-16 code units. Absent until a valid finish. */
	finishReason?: string;
	/** Complete SSE frames inspected, including comments. */
	events: number;
	/** Explicit empty/nonstring finish fields, excluding ordinary null placeholders. */
	invalidFinishReasons: number;
	/** Whether the stream ended within an event or while Gemini still awaited a CRLF continuation. */
	pendingEvent: boolean;
	inspectionDisabled?: string;
	/** Bytes actually forwarded, excluding any suffix after a hard terminal. */
	bytes: number;
}

export interface GuardedFetchOptions {
	api: GuardApi;
	signal?: AbortSignal;
	/** Opt in to ending Chat/Gemini tails after this much pending-read idle time. Default 0 (off). */
	tailIdleMs?: number;
	/** Cumulative pending-read time after a finish; heartbeats cannot reset it. Default 10000. */
	tailMaxMs?: number;
	/** Raw bytes per event through the adapter's complete dispatch delimiter. Default 8 MiB. */
	maxEventBytes?: number;
	/** Observers never hold up reading/cleanup; synchronous throws and rejected promises are isolated. */
	onEnd?: (outcome: GuardOutcome) => void | PromiseLike<void>;
	onError?: (error: unknown) => void | PromiseLike<void>;
}

const APIS = new Set<GuardApi>(["openai-responses", "openai-completions", "anthropic-messages", "google-generative-ai"]);
const DEFAULT_MAX_EVENT_BYTES = 8 * 1024 * 1024;
const MAX_TIMER_MS = 2 ** 31 - 1;
type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => typeof value === "object" && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function validate(options: GuardedFetchOptions): void {
	if (!options || !APIS.has(options.api)) throw new TypeError("stream-tail-guard requires an explicit supported api");
	for (const key of ["tailIdleMs", "tailMaxMs"] as const) {
		const value = options[key];
		if (value !== undefined && (!Number.isFinite(value) || value < (key === "tailMaxMs" ? 1 : 0) || value > MAX_TIMER_MS)) {
			throw new RangeError(`${key} must be finite and between ${key === "tailMaxMs" ? 1 : 0} and ${MAX_TIMER_MS}`);
		}
	}
	if (options.maxEventBytes !== undefined && (!Number.isSafeInteger(options.maxEventBytes) || options.maxEventBytes < 1)) {
		throw new RangeError("maxEventBytes must be a positive safe integer");
	}
}

function observe<T>(observer: ((value: T) => void | PromiseLike<void>) | undefined, value: T): void {
	try {
		void Promise.resolve(observer?.(value)).catch(() => {});
	} catch {
		// Observability must not affect the consumer, cancellation, or another observer.
	}
}

type Inspection = { kind: "terminal"; terminal: string } | { kind: "finish"; finishReason: string }
	| { kind: "heartbeat" | "usage" | "other" };
const OTHER: Inspection = { kind: "other" };
const CHAT_USAGE_KEYS = new Set(["id", "object", "created", "model", "system_fingerprint", "service_tier", "choices", "usage"]);
const GEMINI_USAGE_KEYS = new Set(["candidates", "usageMetadata", "modelVersion", "responseId", "createTime"]);

function inspect(api: GuardApi, event: SseEvent, invalidFinish: () => void): Inspection {
	if (!event.valid) return OTHER;
	if (event.heartbeat) return { kind: "heartbeat" };
	if (!event.hasData) return OTHER;
	if (api === "openai-completions" && event.data === "[DONE]") return { kind: "terminal", terminal: "done" };
	let payload: unknown;
	try {
		payload = JSON.parse(event.data);
	} catch {
		return OTHER;
	}
	if (!record(payload)) return OTHER;

	if (api === "openai-responses") {
		// The OpenAI SDK wraps thread.* payloads in { event, data }; pi cannot
		// consume a Responses type inside that envelope.
		if (event.name.startsWith("thread.")) return OTHER;
		// The adapter dispatches on the JSON type, never on a fallback event name.
		const type = payload.type;
		if (type === "response.completed" || type === "response.incomplete") {
			if (!record(payload.response)) return OTHER;
			const response = payload.response;
			if (response.output !== undefined && !Array.isArray(response.output)) return OTHER;
			if (response.usage != null && !record(response.usage)) return OTHER;
			return { kind: "terminal", terminal: type };
		}
		if (type === "response.failed" || (type === "error" && nonempty(payload.message))) {
			return { kind: "terminal", terminal: type };
		}
		return OTHER;
	}
	if (api === "anthropic-messages") {
		// Both the SDK and pi's native adapter filter by SSE event name before consuming JSON.
		if (payload.type === "message_stop" && event.name === "message_stop") {
			return { kind: "terminal", terminal: "message_stop" };
		}
		if (payload.type === "error" && event.name === "error" && record(payload.error) && nonempty(payload.error.message)) {
			return { kind: "terminal", terminal: "error" };
		}
		return OTHER;
	}

	// A typed payload from another protocol cannot become a Chat/Gemini finish.
	if ("type" in payload || "error" in payload || (event.name !== "" && event.name !== "message")) return OTHER;
	const candidates = api === "openai-completions" ? payload.choices : payload.candidates;
	const reasonField = api === "openai-completions" ? "finish_reason" : "finishReason";
	if (Array.isArray(candidates)) for (const candidate of candidates) {
		if (record(candidate) && candidate[reasonField] != null && !nonempty(candidate[reasonField])) invalidFinish();
	}
	if (api === "openai-completions") {
		if (!Array.isArray(payload.choices)) return OTHER;
		if (payload.choices.length === 1 && record(payload.choices[0]) && nonempty(payload.choices[0].finish_reason)) {
			return { kind: "finish", finishReason: payload.choices[0].finish_reason };
		}
		if (payload.choices.length === 0 && record(payload.usage) && Object.keys(payload).every((key) => CHAT_USAGE_KEYS.has(key))) {
			return { kind: "usage" };
		}
		return OTHER;
	}
	if (record(payload.promptFeedback) && nonempty(payload.promptFeedback.blockReason)
		&& payload.promptFeedback.blockReason !== "BLOCK_REASON_UNSPECIFIED"
		&& (payload.candidates === undefined || (Array.isArray(payload.candidates) && payload.candidates.length === 0))) {
		return { kind: "terminal", terminal: "promptFeedback.blockReason" };
	}
	if (Array.isArray(payload.candidates) && payload.candidates.length === 1
		&& record(payload.candidates[0]) && nonempty(payload.candidates[0].finishReason)) {
		return { kind: "finish", finishReason: payload.candidates[0].finishReason };
	}
	if ((payload.candidates === undefined || (Array.isArray(payload.candidates) && payload.candidates.length === 0))
		&& record(payload.usageMetadata) && Object.keys(payload).every((key) => GEMINI_USAGE_KEYS.has(key))) {
		return { kind: "usage" };
	}
	return OTHER;
}

/**
 * Preserve raw bytes, including partial JSON at EOF. Detection never repairs payloads.
 * Each input byte is scanned once; line buffers grow geometrically and JSON is parsed
 * only at a complete event. The outer stream has HWM 0, so hooks/paused consumers never
 * cause background reads or count toward a network timeout.
 */
export function guardSseBody(body: ReadableStream<Uint8Array>, options: GuardedFetchOptions): ReadableStream<Uint8Array> {
	validate(options);
	const framer = new SseFramer(options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES, options.api === "google-generative-ai");
	const reader = body.getReader();
	const idleMs = options.tailIdleMs ?? 0;
	const maxMs = options.tailMaxMs ?? 10000;
	let controller: ReadableStreamDefaultController<Uint8Array>;
	let ended = false;
	let bytes = 0;
	let events = 0;
	let invalidFinishReasons = 0;
	let terminal: string | undefined;
	let finishReason: string | undefined;
	let inspectionDisabled: string | undefined;
	let softActive = false;
	let softDisabled = false;
	let waitedMs = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abortListening = false;
	let cancellation: Promise<void> | undefined;

	function clearTimer(): void {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	}

	function end(reason: GuardOutcome["reason"], error?: unknown): void {
		if (ended) return;
		ended = true;
		clearTimer();
		if (abortListening) {
			options.signal!.removeEventListener("abort", abort);
			abortListening = false;
		}
		const pendingEvent = framer.partial;
		framer.dispose();
		// Settle the downstream stream before calling user-supplied upstream cleanup,
		// which can synchronously re-enter through an abort or consumer cancellation.
		if (reason === "upstream-error" || (reason === "cancelled" && options.signal?.aborted)) {
			controller.error(error);
		} else if (reason !== "cancelled") {
			controller.close();
		}
		if (reason === "terminal" || reason === "tail-idle" || reason === "cancelled") {
			// Cancel exactly once. Do not wait for a possibly hanging underlying cancel
			// before closing the guarded stream or releasing the reader lock.
			try {
				cancellation = reader.cancel(error).catch((failure) => observe(options.onError, failure));
			} catch (failure) {
				observe(options.onError, failure);
			}
		}
		reader.releaseLock();
		if (reason === "upstream-error") observe(options.onError, error);
		observe(options.onEnd, {
			reason,
			...(terminal ? { terminal } : {}),
			...(finishReason ? { finishReason } : {}),
			...(inspectionDisabled ? { inspectionDisabled } : {}),
			bytes, events, invalidFinishReasons, pendingEvent,
		});
	}

	function abort(): void {
		end("cancelled", options.signal?.reason ?? new DOMException("The operation was aborted", "AbortError"));
	}

	function onEvent(event: SseEvent): boolean {
		events++;
		const hit = inspect(options.api, event, () => { invalidFinishReasons++; });
		if (hit.kind === "terminal") {
			terminal = hit.terminal;
			return false;
		}
		if (softActive && hit.kind !== "heartbeat" && hit.kind !== "usage") {
			// This includes repeated finishes: new content, errors and unknown extensions
			// after a finish can never be hidden by a later soft timeout.
			softActive = false;
			softDisabled = true;
		}
		if (hit.kind === "finish") {
			finishReason = hit.finishReason.slice(0, 120);
			if (idleMs > 0 && !softDisabled) softActive = true;
		}
		return true;
	}

	return new ReadableStream<Uint8Array>({
		start(value) {
			controller = value;
			if (options.signal?.aborted) abort();
			else if (options.signal) {
				options.signal.addEventListener("abort", abort, { once: true });
				abortListening = true;
			}
		},
		async pull() {
			// Empty upstream chunks must not strand a pending HWM-0 read.
			while (!ended) {
				const started = performance.now();
				const counting = softActive;
				try {
					// Call read first: already queued chunks resolve in microtasks before even
					// a zero-delay timer, including when the cumulative budget is exhausted.
					const pending = reader.read();
					if (softActive && !framer.partial) {
						timer = setTimeout(() => end("tail-idle"), Math.max(0, Math.min(idleMs, maxMs - waitedMs)));
					}
					const next = await pending;
					clearTimer();
					if (ended) return;
					if (counting) waitedMs += performance.now() - started;
					if (next.done) {
						end("eof");
						return;
					}
					const length = framer.scan(next.value, onEvent);
					if (framer.disabled) {
						inspectionDisabled = framer.disabledReason;
						softActive = false;
						softDisabled = true;
					}
					if (length > 0) {
						controller.enqueue(length === next.value.length ? next.value : next.value.subarray(0, length));
						bytes += length;
					}
					if (terminal) end("terminal");
					if (length > 0) return;
				} catch (error) {
					if (!ended) end("upstream-error", error);
				}
			}
		},
		cancel(reason) {
			end("cancelled", reason);
			return cancellation;
		},
	}, { highWaterMark: 0 });
}

/** Guard successful SSE responses only; failed and non-SSE responses retain their identity. */
export function createGuardedFetch(baseFetch: FetchLike, options: GuardedFetchOptions): FetchLike {
	validate(options);
	return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		const signal = options.signal && requestSignal && options.signal !== requestSignal
			? AbortSignal.any([options.signal, requestSignal]) : options.signal ?? requestSignal ?? undefined;
		let response: Response;
		try {
			response = await baseFetch(input, signal ? { ...init, signal } : init);
		} catch (error) {
			observe(options.onError, error);
			observe(options.onEnd, { reason: signal?.aborted ? "cancelled" : "upstream-error", bytes: 0, events: 0, invalidFinishReasons: 0, pendingEvent: false });
			throw error;
		}
		if (!response.ok || !response.body || response.bodyUsed || response.body.locked) return response;
		const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
		if (mime !== "text/event-stream") return response;
		const headers = new Headers(response.headers);
		headers.delete("content-length");
		headers.delete("content-encoding");
		const guarded = new Response(guardSseBody(response.body, { ...options, signal }), {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
		try {
			Object.defineProperties(guarded, {
				url: { value: response.url, configurable: true },
				redirected: { value: response.redirected, configurable: true },
				type: { value: response.type, configurable: true },
			});
		} catch (error) {
			// Metadata is best-effort on restricted Response implementations. The
			// guarded body owns the reader now; never return the locked original.
			observe(options.onError, error);
		}
		return guarded;
	};
}
