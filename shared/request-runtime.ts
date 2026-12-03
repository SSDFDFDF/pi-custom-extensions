/**
 * Session-owned request middleware for Pi 1.7's ModelRuntime.
 *
 * Keep Agent.streamFunction intact: Pi uses its identity to avoid resolving
 * authentication twice for summaries. Provider registrations are never changed.
 * A request is owned only when both its payload callback and live run signal
 * match one captured session. Unknown/ambiguous requests pass through.
 */
import { randomUUID } from "node:crypto";
import { registerRequest } from "./request-control.ts";

export interface RequestModel {
	provider: string;
	api: string;
	id: string;
	[key: string]: unknown;
}
export interface RequestOptions {
	signal?: AbortSignal;
	onPayload?: unknown;
	fetch?: typeof globalThis.fetch;
	[key: string]: unknown;
}
export interface RequestScope {
	id: string;
	manager: object;
	parentSignal: AbortSignal;
	signal: AbortSignal;
}
export interface RequestMessage {
	stopReason?: string;
	rawStopReason?: string;
	[key: string]: unknown;
}
export interface RequestHooks {
	options?: RequestOptions;
	onResult?: (message: RequestMessage) => unknown;
	onError?: (error: unknown) => unknown;
	/** Mandatory resource cleanup, including when its extension owner has retired. */
	onSettled?: () => unknown;
}
export type RequestMiddleware = (model: RequestModel, options: RequestOptions, scope: RequestScope) => RequestHooks;
interface ResultStream { result(): Promise<RequestMessage> }
type StreamSimple = (model: RequestModel, context: unknown, options?: RequestOptions) => ResultStream;
interface RuntimeLike { streamSimple: StreamSimple }
interface SessionLike {
	sessionManager?: object;
	modelRuntime?: RuntimeLike;
	agent?: { signal?: AbortSignal; onPayload?: unknown };
	_agentRunAbortRequested?: boolean;
}
interface Binding {
	session: WeakRef<SessionLike>;
	manager: object;
	key: symbol;
	middleware: RequestMiddleware;
	active: boolean;
}
interface RuntimeState {
	runtime: RuntimeLike;
	original: StreamSimple;
	descriptor?: PropertyDescriptor;
	wrapped: StreamSimple;
	bindings: Set<Binding>;
}
interface SharedState {
	sessions: WeakMap<object, WeakRef<SessionLike>>;
	runtimes: WeakMap<RuntimeLike, RuntimeState>;
}
const STATE = Symbol.for("pi.requestRuntime");
const PATCH = Symbol.for("pi.requestRuntime.capture");
const globals = globalThis as typeof globalThis & { [STATE]?: SharedState };
const state = globals[STATE] ??= { sessions: new WeakMap(), runtimes: new WeakMap() };

function observe(callback: (() => unknown) | undefined): void {
	try {
		const result = callback?.();
		if (result && typeof (result as PromiseLike<unknown>).then === "function") {
			void Promise.resolve(result).catch(() => {});
		}
	} catch { /* Observers do not own request control. */ }
}

/** Explicit host injection for SDK embedders and isolated tests. */
export function registerRequestSession(session: SessionLike): void {
	const manager = session.sessionManager;
	if (manager && typeof manager === "object") state.sessions.set(manager, new WeakRef(session));
}

export function installRequestRuntime(sessionClass: unknown): { installed: boolean; reason?: string } {
	const proto = (sessionClass as { prototype?: Record<PropertyKey, unknown> } | undefined)?.prototype;
	if (!proto || typeof proto._bindExtensionCore !== "function") {
		return { installed: false, reason: "Pi session request binding is unavailable" };
	}
	if (Object.hasOwn(proto, PATCH)) return { installed: true };
	const names = ["_bindExtensionCore", "bindExtensions", "dispose"].filter(name => typeof proto[name] === "function");
	const descriptors = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(proto, name)]));
	if (!Object.isExtensible(proto) || [...descriptors.values()].some(descriptor => descriptor && !descriptor.configurable)) {
		return { installed: false, reason: "Pi session lifecycle methods cannot be safely wrapped" };
	}
	const changed: string[] = [];
	try {
		for (const name of names) {
			const original = proto[name] as (this: SessionLike, ...args: unknown[]) => unknown;
			const wrapped = name === "dispose" ? function (this: SessionLike, ...args: unknown[]) {
				try { return original.apply(this, args); }
				finally { releaseSession(this); }
			} : function (this: SessionLike, ...args: unknown[]) {
				const manager = this.sessionManager;
				const previous = manager && state.sessions.get(manager);
				registerRequestSession(this);
				const registration = manager && state.sessions.get(manager);
				const rollback = () => {
					if (!manager || state.sessions.get(manager) !== registration) return;
					if (previous) state.sessions.set(manager, previous);
					else state.sessions.delete(manager);
				};
				try {
					const result = original.apply(this, args);
					if (result instanceof Promise) return result.catch(error => { rollback(); throw error; });
					return result;
				} catch (error) { rollback(); throw error; }
			};
			Object.defineProperty(proto, name, {
				value: wrapped, configurable: true, writable: true,
				enumerable: descriptors.get(name)?.enumerable ?? false,
			});
			changed.push(name);
		}
		// Commit only after every lifecycle method was installed successfully.
		Object.defineProperty(proto, PATCH, { value: true });
		return { installed: true };
	} catch {
		for (const name of changed.reverse()) {
			const descriptor = descriptors.get(name);
			if (descriptor) Object.defineProperty(proto, name, descriptor);
			else Reflect.deleteProperty(proto, name);
		}
		return { installed: false, reason: "Pi session lifecycle wrapper installation failed" };
	}
}

function restoreIfUnused(entry: RuntimeState): void {
	if (entry.bindings.size === 0 && entry.runtime.streamSimple === entry.wrapped) {
		try {
			if (entry.descriptor) Object.defineProperty(entry.runtime, "streamSimple", entry.descriptor);
			else Reflect.deleteProperty(entry.runtime, "streamSimple");
		} catch {
			// A host can freeze the object after installation. The empty wrapper
			// remains a pure delegate; cleanup must not make session.dispose fail.
			return;
		}
		if (state.runtimes.get(entry.runtime) === entry) state.runtimes.delete(entry.runtime);
	}
}

function releaseSession(session: SessionLike): void {
	const manager = session.sessionManager;
	const entry = session.modelRuntime && state.runtimes.get(session.modelRuntime);
	if (entry) {
		for (const binding of entry.bindings) {
			if (binding.session.deref() === session) {
				binding.active = false;
				entry.bindings.delete(binding);
			}
		}
		restoreIfUnused(entry);
	}
	if (manager && state.sessions.get(manager)?.deref() === session) state.sessions.delete(manager);
}

function currentBinding(binding: Binding): boolean {
	const session = binding.session.deref();
	return binding.active && !!session && state.sessions.get(binding.manager)?.deref() === session;
}

function ownedBindings(runtime: RuntimeState, options: RequestOptions | undefined): Binding[] {
	if (!options?.signal || options.signal.aborted || typeof options.onPayload !== "function") return [];
	const matches: Binding[] = [];
	let owner: SessionLike | undefined;
	for (const binding of runtime.bindings) {
		const session = binding.session.deref();
		if (!binding.active || !session || state.sessions.get(binding.manager)?.deref() !== session) continue;
		if (session._agentRunAbortRequested || session.agent?.signal !== options.signal ||
			session.agent?.onPayload !== options.onPayload) continue;
		if (owner && owner !== session) return []; // Shared hooks/signals are not proof of ownership.
		owner = session;
		matches.push(binding);
	}
	return matches;
}

function wrapRuntime(runtime: RuntimeLike): RuntimeState {
	const original = runtime.streamSimple;
	const entry: RuntimeState = { runtime, original, descriptor: Object.getOwnPropertyDescriptor(runtime, "streamSimple"), wrapped: original, bindings: new Set() };
	entry.wrapped = function (this: RuntimeLike, model, context, options) {
		const bindings = ownedBindings(entry, options);
		if (!bindings.length || !options?.signal) return original.call(this, model, context, options);
		const controller = new AbortController();
		const parentSignal = options.signal;
		const onAbort = () => controller.abort(parentSignal.reason);
		parentSignal.addEventListener("abort", onAbort, { once: true });
		if (parentSignal.aborted) onAbort();
		const scope: RequestScope = {
			id: randomUUID(), manager: bindings[0]!.manager, parentSignal, signal: controller.signal,
		};
		const unregister = registerRequest(scope.manager, {
			parentSignal, signal: controller.signal, abort: () => controller.abort(new Error("Provider request stalled")),
		});
		const hooks: Array<{ binding: Binding; result: RequestHooks }> = [];
		let nextOptions: RequestOptions = { ...options, signal: controller.signal };
		let cleaned = false;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			unregister();
			parentSignal.removeEventListener("abort", onAbort);
			for (const hook of hooks) observe(() => hook.result.onSettled?.());
		};
		try {
			for (const binding of bindings) {
				// Snapshot middleware for this request. Reload only affects future requests.
				// A broken middleware must not prevent the underlying request.
				try {
					const result = binding.middleware(model, { ...nextOptions }, scope);
					hooks.push({ binding, result });
					if (result.options) nextOptions = { ...result.options, signal: controller.signal };
				} catch { /* Delegate with the last valid options. */ }
			}
			const stream = original.call(this, model, context, nextOptions);
			void stream.result().then(message => {
				cleanup();
				for (const hook of hooks) if (currentBinding(hook.binding)) observe(() => hook.result.onResult?.(message));
			}, error => {
				cleanup();
				for (const hook of hooks) if (currentBinding(hook.binding)) observe(() => hook.result.onError?.(error));
			});
			return stream;
		} catch (error) {
			cleanup();
			for (const hook of hooks) if (currentBinding(hook.binding)) observe(() => hook.result.onError?.(error));
			throw error;
		}
	};
	Object.defineProperty(runtime, "streamSimple", {
		value: entry.wrapped, configurable: true, writable: true,
		enumerable: entry.descriptor?.enumerable ?? false,
	});
	state.runtimes.set(runtime, entry);
	return entry;
}

export interface MiddlewareBinding {
	installed: boolean;
	reason?: string;
	dispose(): void;
}

/** Replace only this owner's middleware. Disposing a stale owner is harmless. */
export function bindRequestMiddleware(manager: object, key: symbol, middleware: RequestMiddleware): MiddlewareBinding {
	const session = state.sessions.get(manager)?.deref();
	const runtime = session?.modelRuntime;
	if (!session || session.sessionManager !== manager || !runtime || typeof runtime.streamSimple !== "function" ||
		typeof session.agent?.onPayload !== "function") {
		return { installed: false, reason: "No captured session with a supported ModelRuntime request path", dispose() {} };
	}
	let entry = state.runtimes.get(runtime);
	if (entry && runtime.streamSimple !== entry.wrapped) {
		return { installed: false, reason: "ModelRuntime.streamSimple was replaced; keeping the current owner", dispose() {} };
	}
	if (!entry) {
		try { entry = wrapRuntime(runtime); }
		catch { return { installed: false, reason: "ModelRuntime.streamSimple cannot be wrapped", dispose() {} }; }
	}
	for (const binding of entry.bindings) {
		if (!binding.active || !binding.session.deref() || (binding.manager === manager && binding.key === key)) {
			binding.active = false;
			entry.bindings.delete(binding);
		}
	}
	const binding: Binding = { session: new WeakRef(session), manager, key, middleware, active: true };
	entry.bindings.add(binding);
	const owner = entry;
	return {
		installed: true,
		dispose() {
			if (!binding.active) return;
			binding.active = false;
			owner.bindings.delete(binding);
			restoreIfUnused(owner);
		},
	};
}
