import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadTs } from "./_jiti.mjs";
import {
	PROVIDER, CONTEXT, model, assistant, bounded, unitRuntime, unitSession,
	offlineSdk, sseResponse, syntheticProvider,
} from "./_runtime.mjs";

// Shared sources are outside this package. jiti resolves relative imports from
// _jiti.mjs, so always pass absolute paths here.
const { installRequestRuntime, registerRequestSession, bindRequestMiddleware } = await loadTs(
	fileURLToPath(new URL("../../shared/request-runtime.ts", import.meta.url)),
);
const { abortRequest, canAbortRequest } = await loadTs(
	fileURLToPath(new URL("../../shared/request-control.ts", import.meta.url)),
);

function bind(t, owner, middleware = () => ({}), key = Symbol("middleware")) {
	registerRequestSession(owner.session);
	const binding = bindRequestMiddleware(owner.manager, key, middleware);
	t.after(() => binding.dispose());
	assert.equal(binding.installed, true, binding.reason);
	return binding;
}

async function finish(call, message = assistant(call.model)) {
	call.resolve(message);
	assert.equal(await call.stream.result(), message);
	return message;
}

function assertClean(owner, listenerCount = 0) {
	assert.equal(canAbortRequest(owner.manager), false, "settled request is not abortable");
	assert.equal(abortRequest(owner.manager), "unavailable");
	assert.equal(getEventListeners(owner.parent.signal, "abort").length, listenerCount, "parent abort listener is removed");
}

test("request runtime: unsupported host/session fails closed without mutation", () => {
	for (const candidate of [undefined, {}, class MissingBinding {}]) {
		const result = installRequestRuntime(candidate);
		assert.equal(result.installed, false);
		assert.equal(typeof result.reason, "string");
	}
	for (const session of [{}, { sessionManager: {}, agent: {} }, { sessionManager: {}, modelRuntime: {} }]) {
		registerRequestSession(session);
		const result = bindRequestMiddleware(session.sessionManager ?? {}, Symbol(), () => ({}));
		assert.equal(result.installed, false);
		assert.equal(typeof result.reason, "string");
		assert.doesNotThrow(() => { result.dispose(); result.dispose(); });
	}
});

test("request runtime: capture precedes host binding, installation is idempotent and failed binds roll back", async (t) => {
	const { runtime, calls } = unitRuntime();
	const old = unitSession(runtime);
	let oldHits = 0;
	bind(t, old, () => { oldHits++; return {}; });
	class Host {
		constructor(owner) { Object.assign(this, owner.session); }
		_bindExtensionCore(body) { return body(this); }
		async bindExtensions(body) { return body(this); }
	}
	assert.equal(installRequestRuntime(Host).installed, true);
	const first = Host.prototype._bindExtensionCore;
	assert.equal(installRequestRuntime(Host).installed, true);
	assert.equal(Host.prototype._bindExtensionCore, first);
	const fresh = unitSession(runtime, old.manager);
	const host = new Host(fresh);
	const sentinel = new Error("host rejected binding");
	for (const method of ["_bindExtensionCore", "bindExtensions"]) {
		const body = () => {
			const binding = bindRequestMiddleware(old.manager, Symbol(), () => ({}));
			assert.equal(binding.installed, true, "session captured before host body");
			binding.dispose();
			throw sentinel;
		};
		if (method === "bindExtensions") await assert.rejects(host[method](body), (error) => error === sentinel);
		else assert.throws(() => host[method](body), (error) => error === sentinel);
		runtime.streamSimple(model(), CONTEXT, old.options());
		await finish(calls.at(-1));
	}
	assert.equal(oldHits, 2, "failed replacement restores the previous captured session");
	let freshHits = 0;
	host._bindExtensionCore(() => {
		const binding = bindRequestMiddleware(old.manager, Symbol(), () => { freshHits++; return {}; });
		t.after(() => binding.dispose());
		assert.equal(binding.installed, true);
	});
	runtime.streamSimple(model(), CONTEXT, fresh.options());
	await finish(calls.at(-1));
	assert.equal(freshHits, 1);
	assert.equal(oldHits, 2);
});

test("request runtime: same runtime and same session id still isolate exact managers and child cancellation", async (t) => {
	const { runtime, calls, original } = unitRuntime();
	const a = unitSession(runtime);
	const b = unitSession(runtime);
	const scopesA = [];
	const scopesB = [];
	const identityA = a.agent.streamFunction;
	const identityB = b.agent.streamFunction;
	const bindingA = bind(t, a, (_model, _options, scope) => { scopesA.push(scope); return {}; });
	const wrapper = runtime.streamSimple;
	const bindingB = bind(t, b, (_model, _options, scope) => { scopesB.push(scope); return {}; });
	assert.equal(runtime.streamSimple, wrapper, "one runtime wrapper for all sessions");
	assert.equal(a.manager.getSessionId(), b.manager.getSessionId());
	assert.notEqual(a.manager, b.manager);
	for (const owner of [b, a]) {
		const options = owner.options();
		const stream = runtime.streamSimple(model(), CONTEXT, options);
		assert.equal(stream, calls.at(-1).stream);
		assert.equal(calls.at(-1).options.onPayload, options.onPayload);
		assert.equal(options.signal, owner.parent.signal, "caller options stay untouched");
	}
	assert.equal(scopesA.length, 1);
	assert.equal(scopesB.length, 1);
	assert.notEqual(scopesA[0].id, scopesB[0].id);
	for (const [owner, scope] of [[a, scopesA[0]], [b, scopesB[0]]]) {
		assert.equal(scope.manager, owner.manager);
		assert.equal(scope.parentSignal, owner.parent.signal);
		assert.notEqual(scope.signal, scope.parentSignal);
		assert.equal(canAbortRequest(owner.manager, owner.parent.signal), true);
	}
	assert.equal(canAbortRequest({ getSessionId: () => "same-id" }), false);
	assert.equal(abortRequest(a.manager), "direct");
	assert.equal(scopesA[0].signal.aborted, true);
	assert.equal(a.parent.signal.aborted, false);
	assert.equal(scopesB[0].signal.aborted, false);
	assert.equal(canAbortRequest(b.manager), true);
	await Promise.all(calls.map((call) => finish(call)));
	assertClean(a);
	assertClean(b);
	assert.equal(a.agent.streamFunction, identityA);
	assert.equal(b.agent.streamFunction, identityB);
	bindingA.dispose();
	assert.equal(runtime.streamSimple, wrapper, "remaining session retains the runtime wrapper");
	bindingB.dispose();
	assert.equal(runtime.streamSimple, original);
});

test("request runtime: unknown, auxiliary, stale and ambiguous ownership pass options through verbatim", async (t) => {
	const { runtime, calls } = unitRuntime();
	const owner = unitSession(runtime);
	let hits = 0;
	bind(t, owner, () => { hits++; return {}; });
	const cases = [
		["no options", undefined],
		["no callbacks", {}],
		["id alone is not ownership", { sessionId: "same-id" }],
		["missing onPayload", owner.options({ onPayload: undefined })],
		["different onPayload", owner.options({ onPayload: (payload) => payload })],
		["missing signal", owner.options({ signal: undefined })],
		["aux signal with main callback", owner.options({ signal: new AbortController().signal })],
		["already aborted signal", owner.options({ signal: AbortSignal.abort() })],
	];
	for (const [label, options] of cases) {
		assert.equal(runtime.streamSimple(model(), CONTEXT, options), calls.at(-1).stream, label);
		assert.equal(calls.at(-1).options, options, label);
		await finish(calls.at(-1));
		assertClean(owner);
	}
	owner.session._agentRunAbortRequested = true;
	const cancelled = owner.options();
	runtime.streamSimple(model(), CONTEXT, cancelled);
	assert.equal(calls.at(-1).options, cancelled);
	await finish(calls.at(-1));
	owner.session._agentRunAbortRequested = false;
	const stale = owner.options();
	owner.agent.signal = new AbortController().signal;
	runtime.streamSimple(model(), CONTEXT, stale);
	assert.equal(calls.at(-1).options, stale);
	await finish(calls.at(-1));
	const ambiguous = unitSession(runtime);
	ambiguous.agent.signal = owner.agent.signal;
	ambiguous.agent.onPayload = owner.agent.onPayload;
	bind(t, ambiguous, () => { hits++; return {}; });
	const shared = owner.options();
	runtime.streamSimple(model(), CONTEXT, shared);
	assert.equal(calls.at(-1).options, shared, "shared signal and callback cannot identify a unique session");
	await finish(calls.at(-1));
	assert.equal(hits, 0);
});

test("request runtime: on/off-like middleware composes options and keeps one owned child signal", async (t) => {
	const { runtime, calls } = unitRuntime();
	const owner = unitSession(runtime);
	const scopes = [];
	const onResult = [];
	let enabled = false;
	const customFetch = async () => sseResponse();
	const headers = { "x-provider": "preserved" };
	const body = { custom: "body" };
	bind(t, owner, (_model, options, scope) => {
		scopes.push(scope);
		return enabled ? { options: { ...options, guard: true, signal: AbortSignal.abort() } } : {};
	});
	bind(t, owner, (_model, options, scope) => {
		assert.equal(options.signal, scope.signal, "middleware cannot replace the owned signal");
		assert.equal(options.guard, enabled || undefined);
		return { onResult: (message) => onResult.push(message) };
	});
	for (enabled of [false, true, false]) {
		const options = Object.freeze(owner.options({ fetch: customFetch, headers, body }));
		runtime.streamSimple(model(), CONTEXT, options);
		const call = calls.at(-1);
		assert.equal(call.options.fetch, customFetch);
		assert.equal(call.options.headers, headers);
		assert.equal(call.options.body, body);
		assert.equal(call.options.signal, scopes.at(-1).signal);
		assert.equal(call.options.signal.aborted, false);
		assert.equal(call.options.guard, enabled || undefined);
		await finish(call);
		assertClean(owner);
	}
	assert.equal(onResult.length, 3);
	assert.equal(new Set(scopes.map((scope) => scope.id)).size, 3);
	assert.equal(new Set(scopes.map((scope) => scope.signal)).size, 3);
});

test("request runtime: replacement suppresses stale observers and stale dispose cannot remove the new owner", async (t) => {
	const { runtime, calls, original } = unitRuntime();
	const owner = unitSession(runtime);
	const key = Symbol("reloadable");
	const results = [];
	const old = bind(t, owner, () => ({ onResult: () => results.push("old") }), key);
	runtime.streamSimple(model(), CONTEXT, owner.options());
	const first = calls.at(-1);
	const replacement = bind(t, owner, () => ({ onResult: () => results.push("new") }), key);
	old.dispose();
	old.dispose();
	await finish(first);
	runtime.streamSimple(model(), CONTEXT, owner.options());
	await finish(calls.at(-1));
	assert.deepEqual(results, ["new"], "retired generation cannot observe completion of its old request");
	replacement.dispose();
	assert.equal(runtime.streamSimple, original);
	assertClean(owner);
});

test("request runtime: session takeover invalidates old hooks even with a different middleware key", async (t) => {
	const { runtime, calls } = unitRuntime();
	const old = unitSession(runtime);
	const hits = [];
	const oldBinding = bind(t, old, () => { hits.push("old"); return {}; });
	const fresh = unitSession(runtime, old.manager);
	bind(t, fresh, () => { hits.push("fresh"); return {}; });
	const options = old.options();
	runtime.streamSimple(model(), CONTEXT, options);
	assert.equal(calls.at(-1).options, options);
	await finish(calls.at(-1));
	oldBinding.dispose();
	runtime.streamSimple(model(), CONTEXT, fresh.options());
	await finish(calls.at(-1));
	assert.deepEqual(hits, ["fresh"]);
});

test("request runtime: takeover suppresses both result and error observers of the old session", async (t) => {
	for (const outcome of ["resolve", "reject"]) await t.test(outcome, async (st) => {
		const { runtime, calls } = unitRuntime();
		const old = unitSession(runtime);
		const observed = [];
		bind(st, old, () => ({ onResult: () => observed.push("old result"), onError: () => observed.push("old error") }));
		runtime.streamSimple(model(), CONTEXT, old.options());
		const fresh = unitSession(runtime, old.manager);
		bind(st, fresh, () => ({ onResult: () => observed.push("fresh result"), onError: () => observed.push("fresh error") }));
		const value = outcome === "resolve" ? assistant() : new Error("retired request failed");
		const pending = outcome === "resolve" ? calls[0].stream.result() : assert.rejects(calls[0].stream.result(), (error) => error === value);
		calls[0][outcome](value);
		await pending;
		assert.deepEqual(observed, [], "neither generation receives another generation's completion");
		assertClean(old);
		runtime.streamSimple(model(), CONTEXT, fresh.options());
		await finish(calls[1]);
		assert.deepEqual(observed, ["fresh result"]);
	});
});

test("request runtime: host dispose cleans up on throw and disposing a superseded session preserves its replacement", async (t) => {
	const { runtime, calls, original } = unitRuntime();
	const sentinel = new Error("host dispose failed");
	class Host {
		constructor(owner) { Object.assign(this, owner.session); }
		_bindExtensionCore() {}
		dispose() { throw sentinel; }
	}
	assert.equal(installRequestRuntime(Host).installed, true);
	const old = unitSession(runtime);
	old.session = new Host(old);
	const oldBinding = bind(t, old);
	const fresh = unitSession(runtime, old.manager);
	fresh.session = new Host(fresh);
	let hits = 0;
	bind(t, fresh, () => { hits++; return {}; });
	assert.throws(() => old.session.dispose(), (error) => error === sentinel);
	oldBinding.dispose();
	runtime.streamSimple(model(), CONTEXT, fresh.options());
	await finish(calls[0]);
	assert.equal(hits, 1);
	assert.throws(() => fresh.session.dispose(), (error) => error === sentinel);
	assert.equal(runtime.streamSimple, original);
	const missing = bindRequestMiddleware(fresh.manager, Symbol(), () => ({}));
	assert.equal(missing.installed, false, "disposed host is removed from capture");
	missing.dispose();
});

test("request runtime: later outside wrapper survives disposal and a new bind fails without overwriting it", async (t) => {
	const { runtime, calls } = unitRuntime();
	const owner = unitSession(runtime);
	let middlewareCalls = 0;
	const binding = bind(t, owner, () => { middlewareCalls++; return {}; });
	const wrapped = runtime.streamSimple;
	let outerCalls = 0;
	const outer = function (...args) { outerCalls++; return wrapped.apply(this, args); };
	runtime.streamSimple = outer;
	const failed = bindRequestMiddleware(owner.manager, Symbol(), () => assert.fail("refused middleware ran"));
	assert.equal(failed.installed, false);
	assert.equal(typeof failed.reason, "string");
	failed.dispose();
	assert.equal(runtime.streamSimple, outer);
	runtime.streamSimple(model(), CONTEXT, owner.options());
	await finish(calls.at(-1));
	assert.equal(middlewareCalls, 1, "the outside wrapper can delegate to the installed owner");
	binding.dispose();
	assert.equal(runtime.streamSimple, outer);
	const options = owner.options();
	runtime.streamSimple(model(), CONTEXT, options);
	assert.equal(calls.at(-1).options, options);
	await finish(calls.at(-1));
	assert.equal(outerCalls, 2);
	assert.equal(middlewareCalls, 1);
});

test("request runtime: parent abort propagates its reason; cleanup preserves unrelated listeners", async (t) => {
	const { runtime, calls } = unitRuntime();
	const owner = unitSession(runtime);
	const unrelated = () => {};
	owner.parent.signal.addEventListener("abort", unrelated);
	bind(t, owner);
	runtime.streamSimple(model(), CONTEXT, owner.options());
	const child = calls[0].options.signal;
	assert.equal(getEventListeners(owner.parent.signal, "abort").length, 2);
	const reason = new Error("user cancellation");
	owner.parent.abort(reason);
	assert.equal(child.aborted, true);
	assert.equal(child.reason, reason);
	assert.equal(abortRequest(owner.manager), "unavailable");
	await finish(calls[0], assistant(model(), "aborted"));
	assertClean(owner, 1);
	assert.deepEqual(getEventListeners(owner.parent.signal, "abort"), [unrelated]);
});

test("request runtime: overlapping requests remain ambiguous until each result cleans up its own token", async (t) => {
	const { runtime, calls } = unitRuntime();
	const owner = unitSession(runtime);
	bind(t, owner);
	runtime.streamSimple(model(), CONTEXT, owner.options());
	runtime.streamSimple(model(), CONTEXT, owner.options());
	assert.notEqual(calls[0].options.signal, calls[1].options.signal);
	assert.equal(abortRequest(owner.manager), "unavailable");
	await finish(calls[0]);
	assert.equal(canAbortRequest(owner.manager), true, "late cleanup leaves the remaining token");
	assert.equal(abortRequest(owner.manager), "direct");
	assert.equal(calls[0].options.signal.aborted, false);
	assert.equal(calls[1].options.signal.aborted, true);
	await finish(calls[1]);
	assertClean(owner);
});

test("request runtime: result resolves/rejects unchanged and observers run after cleanup without escaping", async (t) => {
	for (const outcome of ["resolve", "reject"]) await t.test(outcome, async (st) => {
		const { runtime, calls } = unitRuntime();
		const owner = unitSession(runtime);
		const seen = [];
		const callback = outcome === "resolve" ? "onResult" : "onError";
		for (const behavior of ["throw", "reject", "ok"]) bind(st, owner, () => ({
			[callback](value) {
				assertClean(owner);
				seen.push([behavior, value]);
				if (behavior === "throw") throw new Error("observer throws");
				if (behavior === "reject") return Promise.reject(new Error("observer rejects"));
			},
		}));
		const stream = runtime.streamSimple(model(), CONTEXT, owner.options());
		const value = outcome === "resolve" ? assistant() : new Error("provider result rejected");
		const pending = outcome === "resolve"
			? stream.result().then((message) => assert.equal(message, value))
			: assert.rejects(stream.result(), (error) => error === value);
		calls[0][outcome](value);
		await pending;
		// Give rejected observer promises a full event-loop turn; node:test also
		// fails this test on unhandled rejections or post-test asynchronous errors.
		await new Promise(setImmediate);
		assert.deepEqual(seen, [["throw", value], ["reject", value], ["ok", value]]);
		assertClean(owner);
		owner.parent.abort();
		assert.equal(calls[0].options.signal.aborted, false, "settled child is detached from parent");
	});
});

test("request runtime: throwing middleware delegates with last valid options and continues the chain", async (t) => {
	const { runtime, calls } = unitRuntime();
	const owner = unitSession(runtime);
	const results = [];
	let observedError = false;
	bind(t, owner, (_model, options) => ({
		options: { ...options, preserved: "first" },
		onResult: () => results.push("first"), onError: () => { observedError = true; },
	}));
	bind(t, owner, (_model, options) => {
		options.preserved = "broken mutation";
		options.signal = AbortSignal.abort();
		throw new Error("middleware unavailable");
	});
	bind(t, owner, (_model, options, scope) => {
		assert.equal(options.preserved, "first");
		assert.equal(options.signal, scope.signal);
		return { onResult: () => results.push("last") };
	});
	const stream = runtime.streamSimple(model(), CONTEXT, owner.options());
	assert.equal(stream, calls[0].stream);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].options.preserved, "first");
	assert.equal(calls[0].options.signal.aborted, false);
	await finish(calls[0]);
	assert.deepEqual(results, ["first", "last"]);
	assert.equal(observedError, false, "middleware failure is not a provider failure");
	assertClean(owner);
});

test("request runtime: synchronous provider/result errors clean up and preserve the original error", async (t) => {
	for (const phase of ["provider", "result"]) await t.test(phase, (st) => {
		const sentinel = new Error(`sync ${phase}`);
		let providerCalls = 0;
		const runtime = { streamSimple() {
			providerCalls++;
			if (phase === "provider") throw sentinel;
			return { result() { throw sentinel; } };
		} };
		const owner = unitSession(runtime);
		const seen = [];
		bind(st, owner, () => ({ onError(error) { assertClean(owner); seen.push(error); throw new Error("observer"); } }));
		bind(st, owner, () => ({ onError: (error) => seen.push(error) }));
		assert.throws(() => runtime.streamSimple(model(), CONTEXT, owner.options()), (error) => error === sentinel);
		assert.equal(providerCalls, 1);
		assert.deepEqual(seen, [sentinel, sentinel]);
		assertClean(owner);
	});
});

test("request runtime: offline real ModelRuntime and SDK", { timeout: 30_000 }, async (t) => {
	const sdk = await offlineSdk(t);
	const install = installRequestRuntime(sdk.AgentSession);
	assert.equal(install.installed, true, install.reason);
	const capture = sdk.AgentSession.prototype._bindExtensionCore;
	assert.equal(installRequestRuntime(sdk.AgentSession).installed, true);
	assert.equal(sdk.AgentSession.prototype._bindExtensionCore, capture);
	t.diagnostic(`SDK under test: ${sdk.sdkUrl}`);

	await t.test("real provider adapters retain custom headers/body/fetch and route each model.api", async (st) => {
		const providerHeaders = { "x-provider-custom": "provider-value" };
		const runtime = await sdk.runtime(st, { headers: providerHeaders });
		const owner = unitSession(runtime);
		const nativeStream = runtime.streamSimple;
		const provider = runtime.getProvider(PROVIDER);
		const providerStream = provider.streamSimple;
		const config = runtime.getRegisteredProviderConfig(PROVIDER);
		const wire = [];
		const results = [];
		const scopes = [];
		const payloads = [];
		const responses = [];
		const customFetch = async (url, init) => {
			wire.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body), signal: init.signal });
			return sseResponse(String(url).includes("/responses") ? "openai-responses" : "openai-completions");
		};
		owner.agent.onPayload = (payload, requestModel) => {
			payloads.push(requestModel.api);
			return { ...payload, custom_body: { retained: true } };
		};
		const getAuth = runtime.getAuth.bind(runtime);
		let authCalls = 0;
		st.mock.method(runtime, "getAuth", (...args) => { authCalls++; return getAuth(...args); });
		const options = () => owner.options({
			fetch: customFetch, headers: { "x-call-custom": "request-value" }, maxRetries: 0,
			onResponse: (response) => responses.push(response),
		});
		// An unwrapped request establishes the real runtime's auth baseline.
		await bounded(runtime.streamSimple(runtime.getModel(PROVIDER, "chat"), CONTEXT, options()).result(), "baseline adapter");
		assert.equal(authCalls, 1);
		const binding = bind(st, owner, (requestModel, next, scope) => {
			scopes.push(scope);
			assert.equal(next.fetch, customFetch);
			return { options: { ...next }, onResult: (message) => results.push([requestModel.api, message]) };
		});
		for (const [id, api, endpoint] of [["chat", "openai-completions", "/chat/completions"], ["responses", "openai-responses", "/responses"]]) {
			const requestModel = runtime.getModel(PROVIDER, id);
			assert.equal(requestModel.api, api);
			const before = authCalls;
			const result = await bounded(runtime.streamSimple(requestModel, CONTEXT, options()).result(), api);
			assert.equal(result.stopReason, "stop", result.errorMessage);
			assert.equal(authCalls - before, 1, "middleware adds no auth resolution");
			const request = wire.at(-1);
			assert.ok(request.url.endsWith(endpoint), request.url);
			assert.equal(request.headers.get("x-provider-custom"), "provider-value");
			assert.equal(request.headers.get("x-call-custom"), "request-value");
			assert.equal(request.headers.get("authorization"), "Bearer synthetic-runtime-key");
			assert.deepEqual(request.body.custom_body, { retained: true });
			assert.equal(request.body.model, id);
			assert.ok(request.signal instanceof AbortSignal);
			assert.equal(results.at(-1)[0], api);
			assert.equal(results.at(-1)[1], result);
			assertClean(owner);
		}
		assert.equal(scopes.length, 2);
		assert.deepEqual(payloads, ["openai-completions", "openai-completions", "openai-responses"]);
		assert.equal(responses.length, 3);
		assert.equal(wire.length, 3, "all requests used the caller's custom fetch");
		assert.equal(runtime.getProvider(PROVIDER), provider);
		assert.equal(provider.streamSimple, providerStream);
		assert.equal(runtime.getRegisteredProviderConfig(PROVIDER), config);
		binding.dispose();
		assert.equal(runtime.streamSimple, nativeStream);
	});

	await t.test("SDK construction/bind/reload captures the real session before extension handlers; stale dispose is harmless", async (st) => {
		const transport = syntheticProvider(sdk.compat);
		const runtime = await sdk.runtime(st, { streamSimple: transport.streamSimple });
		let hits = 0;
		const probe = await sdk.session(st, runtime, {
			middleware: (manager, key) => bindRequestMiddleware(manager, key, () => { hits++; return {}; }),
		});
		// No host registerRequestSession call: constructor _bindExtensionCore
		// must have captured the real object already.
		const early = bindRequestMiddleware(probe.manager, Symbol(), () => ({}));
		assert.equal(early.installed, true, early.reason);
		early.dispose();
		const identity = probe.session.agent.streamFunction;
		await probe.bind();
		assert.equal(probe.starts[0], probe.manager);
		await probe.prompt();
		const stale = probe.bindings[0];
		await bounded(probe.session.reload(), "SDK reload");
		stale.dispose();
		assert.equal(probe.bindings.length, 2);
		assert.equal(probe.session.agent.streamFunction, identity);
		await probe.prompt("after reload");
		assert.equal(hits, 2);
		assert.equal(transport.requests.length, 2);
		assert.deepEqual(transport.errors, []);
		assert.equal(canAbortRequest(probe.manager), false);
	});

	await t.test("two live real sessions share a runtime and identical ids without sharing abort ownership", async (st) => {
		const transport = syntheticProvider(sdk.compat, { hold: true });
		const runtime = await sdk.runtime(st, { streamSimple: transport.streamSimple });
		const scopes = new Map();
		const middleware = (manager, key) => bindRequestMiddleware(manager, key, (_model, _options, scope) => {
			scopes.set(manager, scope);
			return {};
		});
		const a = await sdk.session(st, runtime, { middleware });
		const otherManager = sdk.SessionManager.inMemory(sdk.root);
		st.mock.method(otherManager, "getSessionId", () => a.manager.getSessionId());
		const b = await sdk.session(st, runtime, { middleware, manager: otherManager });
		const identities = [a.session.agent.streamFunction, b.session.agent.streamFunction];
		await b.bind();
		await a.bind();
		assert.equal(a.manager.getSessionId(), b.manager.getSessionId());
		const pendingA = a.prompt("held A");
		const pendingB = b.prompt("held B");
		await bounded(transport.started(2), "both real provider requests started");
		assert.equal(scopes.size, 2);
		assert.notEqual(scopes.get(a.manager).signal, scopes.get(b.manager).signal);
		assert.equal(scopes.get(a.manager).parentSignal, a.session.agent.signal);
		assert.equal(scopes.get(b.manager).parentSignal, b.session.agent.signal);
		const warmController = new AbortController();
		const mainRequest = transport.requests.find((request) => request.options.onPayload === a.session.agent.onPayload);
		assert.ok(mainRequest);
		const warmOptions = sdk.ai.getCacheWarmingRequestOptions(mainRequest.options, warmController.signal);
		assert.equal(warmOptions.onPayload, a.session.agent.onPayload);
		const warmed = runtime.streamSimple(mainRequest.model, mainRequest.context, warmOptions).result();
		await bounded(transport.started(3), "auxiliary request alongside both real main requests");
		assert.equal(transport.requests[2].options.signal, warmController.signal);
		assert.equal(scopes.size, 2, "warming does not acquire a main-request scope");
		assert.equal(canAbortRequest(a.manager), true, "warming does not make A's request registration ambiguous");
		assert.equal(canAbortRequest(b.manager), true);
		warmController.abort();
		assert.equal((await bounded(warmed, "auxiliary request cancellation")).stopReason, "aborted");
		assert.equal(scopes.get(a.manager).signal.aborted, false);
		assert.equal(scopes.get(b.manager).signal.aborted, false);
		assert.equal(abortRequest(a.manager), "direct");
		await pendingA;
		assert.equal(scopes.get(a.manager).parentSignal.aborted, false);
		assert.equal(a.session._agentRunAbortRequested, false);
		assert.equal(scopes.get(b.manager).signal.aborted, false);
		assert.equal(b.session.isStreaming, true);
		assert.equal(canAbortRequest(a.manager), false);
		assert.equal(canAbortRequest(b.manager), true);
		await bounded(b.session.abort(), "real user abort B");
		await pendingB;
		assert.equal(scopes.get(b.manager).signal.aborted, true);
		assert.equal(scopes.get(b.manager).parentSignal.aborted, true);
		assert.equal(canAbortRequest(b.manager), false);
		assert.equal(a.session.agent.streamFunction, identities[0]);
		assert.equal(b.session.agent.streamFunction, identities[1]);
		assert.equal(transport.requests.length, 3);
		assert.deepEqual(transport.errors, []);
	});

	await t.test("real SDK dispose aborts the active stream, retires observers and restores the runtime", async (st) => {
		const transport = syntheticProvider(sdk.compat, { hold: true });
		const runtime = await sdk.runtime(st, { streamSimple: transport.streamSimple });
		const original = runtime.streamSimple;
		const observed = [];
		const probe = await sdk.session(st, runtime, {
			middleware: (manager, key) => bindRequestMiddleware(manager, key, () => ({
				onResult: () => observed.push("result"), onError: () => observed.push("error"),
			})),
		});
		const identity = probe.session.agent.streamFunction;
		await probe.bind();
		const pending = probe.prompt("dispose during active provider stream");
		await bounded(transport.started(1), "request active before dispose");
		const parentSignal = probe.session.agent.signal;
		assert.equal(canAbortRequest(probe.manager), true);
		probe.session.dispose();
		assert.equal(runtime.streamSimple, original, "dispose releases bindings without explicit binding.dispose");
		await pending;
		assert.equal(transport.requests[0].options.signal.aborted, true);
		assert.equal(parentSignal.aborted, true);
		assert.equal(getEventListeners(parentSignal, "abort").length, 0);
		assert.equal(canAbortRequest(probe.manager), false);
		assert.deepEqual(observed, [], "retired session observers never receive late completions");
		assert.equal(probe.session.agent.streamFunction, identity);
		const missing = bindRequestMiddleware(probe.manager, Symbol(), () => ({}));
		assert.equal(missing.installed, false);
		missing.dispose();
		assert.deepEqual(transport.errors, []);
	});

	await t.test("real SDK prompt and compaction keep streamFunction identity and auth counts; summary/warming bypass middleware", async (st) => {
		const transport = syntheticProvider(sdk.compat);
		const runtime = await sdk.runtime(st, { streamSimple: transport.streamSimple });
		const probe = await sdk.session(st, runtime);
		await probe.bind();
		const identity = probe.session.agent.streamFunction;
		const getAuth = runtime.getAuth.bind(runtime);
		let authCalls = 0;
		st.mock.method(runtime, "getAuth", (...args) => { authCalls++; return getAuth(...args); });
		await probe.prompt("baseline first turn");
		const baselinePromptAuth = authCalls;
		assert.equal(baselinePromptAuth, 1);
		await probe.prompt("baseline second turn");
		let before = authCalls;
		await bounded(probe.session.compact("Summarize the offline transcript"), "baseline compaction");
		const baselineSummaryAuth = authCalls - before;
		assert.ok(baselineSummaryAuth > 0, "baseline exercised real summary provider requests");
		const seen = [];
		const binding = bindRequestMiddleware(probe.manager, Symbol(), (_model, _options, scope) => {
			seen.push(scope);
			return {};
		});
		st.after(() => binding.dispose());
		assert.equal(binding.installed, true, binding.reason);
		assert.equal(probe.session.agent.streamFunction, identity);
		before = authCalls;
		await probe.prompt("guarded first turn");
		assert.equal(authCalls - before, baselinePromptAuth);
		await probe.prompt("guarded second turn");
		assert.equal(seen.length, 2);
		before = authCalls;
		const beforeSummaryRequests = transport.requests.length;
		await bounded(probe.session.compact("Summarize the offline transcript"), "guarded compaction");
		assert.equal(authCalls - before, baselineSummaryAuth, "summary auth count does not double after middleware binding");
		assert.ok(transport.requests.length > beforeSummaryRequests);
		assert.equal(seen.length, 2, "real summary requests are outside the main request boundary");
		assert.equal(probe.session.agent.streamFunction, identity);
		assert.equal(canAbortRequest(probe.manager), false);

		// Use pi-ai's real warming option builder; it retains the main payload
		// callback but replaces its signal with a separate warming controller.
		const mainRequest = transport.requests.find((request) => request.options.onPayload === probe.session.agent.onPayload);
		assert.ok(mainRequest);
		const warming = new AbortController();
		const options = sdk.ai.getCacheWarmingRequestOptions(mainRequest.options, warming.signal);
		const requestModel = runtime.getModel(PROVIDER, "chat");
		before = authCalls;
		const warmResult = await bounded(runtime.streamSimple(requestModel, CONTEXT, options).result(), "warming-shaped request");
		assert.equal(warmResult.stopReason, "stop", warmResult.errorMessage);
		assert.equal(authCalls - before, 1);
		assert.equal(transport.requests.at(-1).options.signal, warming.signal);
		assert.equal(seen.length, 2);
		assert.equal(canAbortRequest(probe.manager), false);
		assert.equal(getEventListeners(warming.signal, "abort").length, 0);
		assert.deepEqual(transport.errors, []);
	});
});

for (const inherited of [false, true]) {
	test(`request runtime descriptors: ${inherited ? "inherited" : "own"} accessor never invokes its setter and restores exactly`, async (t) => {
		const { runtime, calls, original } = unitRuntime();
		let backing = original;
		let setters = 0;
		const descriptor = {
			get() { return backing; },
			set(value) { setters++; backing = value; },
			enumerable: false,
			configurable: true,
		};
		const holder = inherited ? {} : runtime;
		if (inherited) {
			delete runtime.streamSimple;
			Object.setPrototypeOf(runtime, holder);
		}
		Object.defineProperty(holder, "streamSimple", descriptor);
		const before = Object.getOwnPropertyDescriptor(holder, "streamSimple");
		const owner = unitSession(runtime);
		let hits = 0;
		// Rebinding after unbind also detects an old wrapper left in the accessor backing value.
		for (let cycle = 0; cycle < 2; cycle++) {
			const binding = bind(t, owner, () => { hits++; return {}; });
			assert.equal(setters, 0, "installation must not invoke an outside setter");
			assert.equal(backing, original, "installation must not replace accessor backing storage");
			const installed = Object.getOwnPropertyDescriptor(runtime, "streamSimple");
			assert.ok(installed && Object.hasOwn(installed, "value"), "wrapper is an own data property");
			assert.equal(installed.value, runtime.streamSimple);
			assert.notEqual(runtime.streamSimple, original);
			runtime.streamSimple(model(), CONTEXT, owner.options());
			await finish(calls.at(-1));
			assert.equal(hits, cycle + 1);
			binding.dispose();
			binding.dispose();
			assert.equal(runtime.streamSimple, original);
			assert.equal(backing, original);
			assert.equal(setters, 0, "restoration must not invoke the setter either");
			assert.equal(Object.hasOwn(runtime, "streamSimple"), !inherited);
			assert.deepEqual(Object.getOwnPropertyDescriptor(holder, "streamSimple"), before);
			assertClean(owner);
		}
	});
}

for (const attributes of [
	{ writable: true, enumerable: false, configurable: true },
	{ writable: false, enumerable: true, configurable: true },
]) {
	test(`request runtime descriptors: own data property is restored ${JSON.stringify(attributes)}`, async (t) => {
		const { runtime, calls, original } = unitRuntime();
		Object.defineProperty(runtime, "streamSimple", { value: original, ...attributes });
		const before = Object.getOwnPropertyDescriptor(runtime, "streamSimple");
		const owner = unitSession(runtime);
		const binding = bind(t, owner);
		runtime.streamSimple(model(), CONTEXT, owner.options());
		await finish(calls[0]);
		binding.dispose();
		assert.equal(runtime.streamSimple, original);
		assert.deepEqual(Object.getOwnPropertyDescriptor(runtime, "streamSimple"), before);
		assertClean(owner);
	});
}

test("request runtime descriptors: nonconfigurable data property is unavailable without mutation", () => {
	const { runtime, original } = unitRuntime();
	Object.defineProperty(runtime, "streamSimple", {
		value: original, writable: true, enumerable: false, configurable: false,
	});
	const before = Object.getOwnPropertyDescriptors(runtime);
	const owner = unitSession(runtime);
	registerRequestSession(owner.session);
	const binding = bindRequestMiddleware(owner.manager, Symbol(), () => ({}));
	assert.equal(binding.installed, false);
	assert.equal(typeof binding.reason, "string");
	binding.dispose();
	assert.deepEqual(Object.getOwnPropertyDescriptors(runtime), before);
	assert.equal(runtime.streamSimple, original);
});

test("request runtime descriptors: frozen runtime is unavailable without changing any property", () => {
	const { runtime, original } = unitRuntime();
	Object.freeze(runtime);
	const before = Object.getOwnPropertyDescriptors(runtime);
	const owner = unitSession(runtime);
	registerRequestSession(owner.session);
	for (let attempt = 0; attempt < 2; attempt++) {
		let binding;
		assert.doesNotThrow(() => { binding = bindRequestMiddleware(owner.manager, Symbol(), () => ({})); });
		assert.equal(binding.installed, false);
		assert.equal(typeof binding.reason, "string");
		assert.doesNotThrow(() => { binding.dispose(); binding.dispose(); });
		assert.equal(runtime.streamSimple, original);
		assert.deepEqual(Object.getOwnPropertyDescriptors(runtime), before);
	}
});

test("request runtime descriptors: immutable host dispose rejects the entire installation, including repeat attempts", () => {
	class Host {
		_bindExtensionCore() {}
		bindExtensions() {}
		dispose() {}
	}
	Object.defineProperty(Host.prototype, "dispose", { writable: false, configurable: false });
	const before = Object.getOwnPropertyDescriptors(Host.prototype);
	const marker = Symbol.for("pi.requestRuntime.capture");
	for (let attempt = 0; attempt < 2; attempt++) {
		let installation;
		assert.doesNotThrow(() => { installation = installRequestRuntime(Host); });
		assert.equal(installation.installed, false);
		assert.equal(typeof installation.reason, "string");
		assert.deepEqual(Object.getOwnPropertyDescriptors(Host.prototype), before, "no capture method may remain partially patched");
		assert.equal(Object.hasOwn(Host.prototype, marker), false, "failed installation must not commit its marker");
	}
});

test("request runtime descriptors: a failed defineProperty rolls back host methods before publishing the marker", () => {
	const proto = {
		_bindExtensionCore() {},
		bindExtensions() {},
		dispose() {},
	};
	const before = Object.getOwnPropertyDescriptors(proto);
	let rejected = 0;
	const proxy = new Proxy(proto, {
		defineProperty(target, key, descriptor) {
			if (key === "dispose" && descriptor.value !== before.dispose.value) {
				rejected++;
				throw new Error("host rejected dispose replacement");
			}
			return Reflect.defineProperty(target, key, descriptor);
		},
	});
	for (let attempt = 0; attempt < 2; attempt++) {
		let installation;
		assert.doesNotThrow(() => { installation = installRequestRuntime({ prototype: proxy }); });
		assert.equal(installation.installed, false);
		assert.equal(typeof installation.reason, "string");
		assert.deepEqual(Object.getOwnPropertyDescriptors(proto), before);
		assert.equal(Object.hasOwn(proto, Symbol.for("pi.requestRuntime.capture")), false);
	}
	assert.equal(rejected, 2, "both installations attempted and rolled back the rejected patch");
});

test("request runtime descriptors: inherited host dispose releases bindings and restores inherited streamSimple", async (t) => {
	const { runtime, calls, original } = unitRuntime();
	delete runtime.streamSimple;
	const runtimeProto = {};
	Object.defineProperty(runtimeProto, "streamSimple", {
		value: original, writable: false, enumerable: false, configurable: false,
	});
	Object.setPrototypeOf(runtime, runtimeProto);
	const inherited = Object.getOwnPropertyDescriptor(runtimeProto, "streamSimple");
	const disposed = [];
	const sentinel = Symbol("dispose result");
	class BaseHost {
		dispose() { disposed.push(this); return sentinel; }
	}
	class Host extends BaseHost {
		constructor(owner) { super(); Object.assign(this, owner.session); }
		_bindExtensionCore() {}
		bindExtensions() {}
	}
	const baseDispose = Object.getOwnPropertyDescriptor(BaseHost.prototype, "dispose");
	assert.equal(Object.hasOwn(Host.prototype, "dispose"), false);
	const installation = installRequestRuntime(Host);
	assert.equal(installation.installed, true, installation.reason);
	assert.deepEqual(Object.getOwnPropertyDescriptor(BaseHost.prototype, "dispose"), baseDispose, "base class method remains unchanged");
	const owner = unitSession(runtime);
	owner.session = new Host(owner);
	const binding = bind(t, owner);
	assert.equal(Object.hasOwn(runtime, "streamSimple"), true);
	runtime.streamSimple(model(), CONTEXT, owner.options());
	await finish(calls[0]);
	assert.equal(owner.session.dispose(), sentinel, "inherited dispose keeps its receiver and result");
	assert.deepEqual(disposed, [owner.session]);
	assert.equal(runtime.streamSimple, original);
	assert.equal(Object.hasOwn(runtime, "streamSimple"), false, "dispose removes the temporary own wrapper");
	assert.deepEqual(Object.getOwnPropertyDescriptor(runtimeProto, "streamSimple"), inherited);
	assert.deepEqual(Object.getOwnPropertyDescriptor(BaseHost.prototype, "dispose"), baseDispose);
	binding.dispose();
	assert.equal(Object.hasOwn(runtime, "streamSimple"), false, "stale binding disposal cannot recreate a property");
	const missing = bindRequestMiddleware(owner.manager, Symbol(), () => ({}));
	assert.equal(missing.installed, false, "disposed session is no longer captured");
	missing.dispose();
	assertClean(owner);
});
