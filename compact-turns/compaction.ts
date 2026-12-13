import { AgentSession, type SessionProjection } from "@earendil-works/pi-coding-agent";

// ctx.compact() would abort an active run. Pi 1.9 exposes the safe between-turn
// path on AgentSession only. Associate each manager with its own host without
// replacing any of Pi's compaction methods or settings.
interface Host {
	sessionManager: object;
	isCompacting: boolean;
	autoCompactionEnabled: boolean;
	_agentRunAbortRequested: boolean;
	_runAutoCompaction(reason: "threshold", willRetry: false): Promise<boolean>;
}

type Owners = WeakMap<object, WeakRef<Host>>;
const OWNERS = Symbol.for("pi.compact-turns.owners.v1");

/** Capture the owner on construction and /reload, once per SDK copy. */
export function captureSessions(): (manager: object) => Host | undefined {
	const proto = AgentSession.prototype as unknown as {
		[OWNERS]?: Owners;
		_bindExtensionCore(this: Host, ...args: unknown[]): unknown;
		_runAutoCompaction?: Host["_runAutoCompaction"];
	};
	const owners = proto[OWNERS] ?? new WeakMap<object, WeakRef<Host>>();
	const original = proto._bindExtensionCore;
	if (!proto[OWNERS] && typeof proto._runAutoCompaction === "function" && typeof original === "function"
		&& Object.isExtensible(proto) && Object.getOwnPropertyDescriptor(proto, "_bindExtensionCore")?.writable) {
		proto._bindExtensionCore = function (...args) {
			const result = original.apply(this, args);
			owners.set(this.sessionManager, new WeakRef(this));
			return result;
		};
		Object.defineProperty(proto, OWNERS, { value: owners });
	}
	return (manager) => {
		const owner = owners.get(manager)?.deref();
		return owner?.sessionManager === manager ? owner : undefined;
	};
}

// Count projected replies, including any tail Pi retained in the context.
// Multiple parallel tool calls in one model response still count once.
export function countReplies(projection: SessionProjection) {
	let count = 0;
	let lastId: string | undefined;
	for (const { messages, sourceEntry } of projection.entries) {
		if (!messages.some((m) => m.role === "assistant" && (m.stopReason === "stop" || m.stopReason === "toolUse"))) continue;
		count++;
		lastId = sourceEntry.id;
	}
	return { count, lastId };
}
