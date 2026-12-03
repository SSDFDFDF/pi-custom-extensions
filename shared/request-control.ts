/** Shared request ownership; the SDK bridge registers only a session's main provider request. */
export interface RequestControl {
	parentSignal: AbortSignal;
	signal: AbortSignal;
	abort: () => void;
}
interface RequestRecord extends RequestControl { aborting: boolean }
export type RequestAbortMode = "direct" | "unavailable";

const REQUEST_CONTROL = Symbol.for("pi.requestControl");
const globals = globalThis as typeof globalThis & {
	[REQUEST_CONTROL]?: WeakMap<object, Set<RequestRecord>>;
};
const requests = globals[REQUEST_CONTROL] ??= new WeakMap<object, Set<RequestRecord>>();

/** Each registration owns a distinct token, even when the same handle is registered twice. */
export function registerRequest(manager: object, request: RequestControl): () => void {
	let active = requests.get(manager);
	if (!active) requests.set(manager, active = new Set());
	const token: RequestRecord = { ...request, aborting: false };
	active.add(token);
	return () => {
		active.delete(token);
		// A late cleanup must not remove a replacement set or another request's token.
		if (active.size === 0 && requests.get(manager) === active) requests.delete(manager);
	};
}

function currentRequest(manager: object | undefined, parentSignal?: AbortSignal): RequestRecord | undefined {
	if (!manager) return undefined;
	const active = requests.get(manager);
	// Registrations remain active until their owner cleans them up. Never guess
	// which overlapping request is the main one, even if one is already aborted.
	if (active?.size !== 1) return undefined;
	const request = active.values().next().value!;
	if (request.aborting || !request.parentSignal || !request.signal ||
		request.parentSignal === request.signal || request.parentSignal.aborted || request.signal.aborted ||
		(parentSignal !== undefined && request.parentSignal !== parentSignal) || typeof request.abort !== "function") {
		return undefined;
	}
	return request;
}

export function canAbortRequest(manager: object | undefined, parentSignal?: AbortSignal): boolean {
	return !!currentRequest(manager, parentSignal);
}

/** Only a synchronous child cancellation earns the watchdog's direct-abort marker. */
export function abortRequest(manager: object | undefined): RequestAbortMode {
	const request = currentRequest(manager);
	if (!request) return "unavailable";
	request.aborting = true;
	try {
		request.abort();
		// User cancellation during abort dispatch takes precedence over a stall.
		return !request.parentSignal.aborted && request.signal.aborted ? "direct" : "unavailable";
	} finally {
		request.aborting = false;
	}
}
