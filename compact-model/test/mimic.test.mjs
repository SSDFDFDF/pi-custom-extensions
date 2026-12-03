import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { load } from "./load.mjs";

const {
	REWRITE_SERVICE_KEY,
	REWRITE_SERVICE_REGISTRY_KEY,
	createRewritingStreamFn,
	resolveMimicService,
	activeMimicProfile,
} = await load("../mimic.ts");
const {
	REWRITE_SERVICE_KEY: PUBLISHED_SERVICE_KEY,
	REWRITE_SERVICE_REGISTRY_KEY: PUBLISHED_REGISTRY_KEY,
	createRewriteService,
	publishRewriteService,
	clearRewriteService,
} = await load("../../client-mimic/rewrite-service.ts");

const globalKeys = [REWRITE_SERVICE_KEY, REWRITE_SERVICE_REGISTRY_KEY];
let savedGlobals;
beforeEach(() => {
	savedGlobals = globalKeys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
	for (const key of globalKeys) delete globalThis[key];
});
afterEach(() => {
	globalKeys.forEach((key, index) => {
		delete globalThis[key];
		if (savedGlobals[index]) Object.defineProperty(globalThis, key, savedGlobals[index]);
	});
});

const MODEL = { provider: "custom-x", api: "openai-completions", id: "cheap-flash" };

/** 假 provider：记录调用参数，返回一个带 result() 的流。 */
const fakeDelegate = (response = { content: [{ type: "text", text: "ok" }] }) => {
	const calls = [];
	const fn = (model, context, options) => {
		calls.push({ model, context, options });
		return { result: async () => response };
	};
	fn.calls = calls;
	return fn;
};

/** 假 client-mimic 服务：记录调用顺序，按需改写。 */
const fakeService = (overrides = {}) => {
	const events = [];
	const service = {
		version: 1,
		activeProfile: () => "codex",
		rewriteHeaders: (headers, model) => {
			events.push({ step: "headers", model });
			headers["user-agent"] = "codex_cli_rs/0.144.4";
			headers["x-stainless-lang"] = null;
			return { profile: "codex" };
		},
		patchPayload: (payload) => {
			events.push({ step: "payload", payload });
			return { profile: "codex", payload: { ...payload, prompt_cache_key: "sess-1" } };
		},
		...overrides,
	};
	service.events = events;
	return service;
};

const options = () => ({ headers: { "x-existing": "1" }, maxTokens: 64 });

test("无 client-mimic 服务 → 完全透传（不注入 headers/onPayload）", async () => {
	const delegate = fakeDelegate();
	const stream = createRewritingStreamFn({ resolveService: () => undefined, delegate });
	const opts = options();
	await stream(MODEL, { messages: [] }, opts);
	assert.equal(delegate.calls.length, 1);
	assert.deepEqual(delegate.calls[0].options, opts);
});

test("服务存在但未激活（activeProfile=null）→ 透传", async () => {
	const delegate = fakeDelegate();
	const service = fakeService({ activeProfile: () => null });
	const stream = createRewritingStreamFn({ resolveService: () => service, delegate });
	await stream(MODEL, { messages: [] }, options());
	assert.equal(service.events.length, 0);
	assert.equal(delegate.calls[0].options.onPayload, undefined);
});

test("激活时先改写 headers，再用 onPayload 改写 body；模型信息透传", async () => {
	const delegate = fakeDelegate();
	const service = fakeService();
	const stream = createRewritingStreamFn({ resolveService: () => service, delegate });

	await stream(MODEL, { messages: [{ role: "user", content: "hi" }] }, options());

	assert.equal(delegate.calls.length, 1);
	const sent = delegate.calls[0].options;
	// 原 headers 保留，伪装头写入，strip 标记保留为 null（pi 的 ProviderHeaders 允许）
	assert.equal(sent.headers["x-existing"], "1");
	assert.equal(sent.headers["user-agent"], "codex_cli_rs/0.144.4");
	assert.equal(sent.headers["x-stainless-lang"], null);
	assert.equal(sent.maxTokens, 64, "其他 stream 选项必须原样保留");

	// 模型信息（provider/api/id）传给服务
	assert.deepEqual(service.events[0], {
		step: "headers",
		model: { provider: "custom-x", api: "openai-completions", id: "cheap-flash" },
	});

	// onPayload 链：payload 经服务改写后返回
	const patched = await sent.onPayload({ model: "m" }, MODEL);
	assert.deepEqual(patched, { model: "m", prompt_cache_key: "sess-1" });
	assert.equal(service.events[1].step, "payload");
});

test("已有 onPayload 时按 prev → mimic 的顺序链式执行", async () => {
	const delegate = fakeDelegate();
	const service = fakeService({
		patchPayload: (payload) => ({ profile: "codex", payload: { ...payload, stage: [...payload.stage, "mimic"] } }),
	});
	const stream = createRewritingStreamFn({ resolveService: () => service, delegate });
	const opts = {
		...options(),
		onPayload: (payload) => ({ ...payload, stage: [...payload.stage, "prev"] }),
	};
	await stream(MODEL, { messages: [] }, opts);

	const patched = await delegate.calls[0].options.onPayload({ stage: [] }, MODEL);
	assert.deepEqual(patched.stage, ["prev", "mimic"]);
});

test("改写抛错不影响请求：headers 保持原样，payload 原样返回", async () => {
	const delegate = fakeDelegate();
	const service = fakeService({
		rewriteHeaders: () => {
			throw new Error("header boom");
		},
		patchPayload: () => {
			throw new Error("body boom");
		},
	});
	const stream = createRewritingStreamFn({ resolveService: () => service, delegate });
	await stream(MODEL, { messages: [] }, options());

	assert.equal(delegate.calls.length, 1, "必须仍然发出请求");
	assert.equal(delegate.calls[0].options.headers["user-agent"], undefined);
	const payload = await delegate.calls[0].options.onPayload({ untouched: true }, MODEL);
	assert.deepEqual(payload, { untouched: true });
});

test("activeProfile 自身抛错 → 视为未激活并透传", async () => {
	const delegate = fakeDelegate();
	const service = fakeService({
		activeProfile: () => {
			throw new Error("boom");
		},
	});
	const stream = createRewritingStreamFn({ resolveService: () => service, delegate });
	await stream(MODEL, { messages: [] }, options());
	assert.equal(delegate.calls[0].options.onPayload, undefined);
});

test("resolveMimicService: 正确发布/版本不符/非法值/清除", () => {
	const holder = {};
	assert.equal(resolveMimicService(holder), undefined);

	holder[REWRITE_SERVICE_KEY] = fakeService();
	assert.ok(resolveMimicService(holder));

	holder[REWRITE_SERVICE_KEY] = { ...fakeService(), version: 99 };
	assert.equal(resolveMimicService(holder), undefined, "版本不符必须拒绝");

	holder[REWRITE_SERVICE_KEY] = { version: 1, activeProfile: () => "x" };
	assert.equal(resolveMimicService(holder), undefined, "缺方法必须拒绝");

	holder[REWRITE_SERVICE_KEY] = "nope";
	assert.equal(resolveMimicService(holder), undefined);
});

test("activeMimicProfile: 有服务 → profile；无服务/抛错 → null", () => {
	assert.equal(activeMimicProfile(() => fakeService()), "codex");
	assert.equal(activeMimicProfile(() => undefined), null);
	assert.equal(
		activeMimicProfile(() =>
			fakeService({
				activeProfile: () => {
					throw new Error("boom");
				},
			}),
		),
		null,
	);
	assert.equal(activeMimicProfile(() => { throw new Error("resolve boom"); }), null);
});

test("registry resolver: A/B select only their key, never singleton/another session", () => {
	assert.equal(REWRITE_SERVICE_KEY, PUBLISHED_SERVICE_KEY);
	assert.equal(REWRITE_SERVICE_REGISTRY_KEY, PUBLISHED_REGISTRY_KEY);
	const a = fakeService({ activeProfile: () => "A" });
	const b = fakeService({ activeProfile: () => "B" });
	const holder = {
		[REWRITE_SERVICE_KEY]: b,
		[REWRITE_SERVICE_REGISTRY_KEY]: new Map([["A", a], ["B", b]]),
	};
	assert.equal(resolveMimicService(holder, "A"), a);
	assert.equal(resolveMimicService(holder, "B"), b);
	assert.equal(resolveMimicService(holder, "missing"), undefined);
	assert.equal(resolveMimicService(holder), undefined, "registry requires explicit session id");

	holder[REWRITE_SERVICE_REGISTRY_KEY].delete("A");
	assert.equal(resolveMimicService(holder, "A"), undefined, "A shutdown must not borrow B");
	holder[REWRITE_SERVICE_REGISTRY_KEY].clear();
	assert.equal(resolveMimicService(holder, "B"), undefined, "empty registry must not use singleton");
});

test("registry resolver: malformed registry or keyed service fails open without fallback", () => {
	const valid = fakeService();
	const holder = { [REWRITE_SERVICE_KEY]: valid };
	assert.equal(resolveMimicService(holder, "A"), valid, "old publisher works without registry");
	for (const registry of [null, undefined, "nope", {}, { get: () => valid }]) {
		holder[REWRITE_SERVICE_REGISTRY_KEY] = registry;
		assert.equal(resolveMimicService(holder, "A"), undefined);
	}
	for (const candidate of [null, "nope", { ...valid, version: 99 }, { version: 1 }]) {
		holder[REWRITE_SERVICE_REGISTRY_KEY] = new Map([["A", candidate], ["B", valid]]);
		assert.equal(resolveMimicService(holder, "A"), undefined);
		assert.equal(resolveMimicService(holder, "B"), valid);
	}
	Object.defineProperty(holder, REWRITE_SERVICE_REGISTRY_KEY, {
		configurable: true,
		get() { throw new Error("registry boom"); },
	});
	assert.equal(resolveMimicService(holder, "A"), undefined);
	delete holder[REWRITE_SERVICE_REGISTRY_KEY];
	holder[REWRITE_SERVICE_KEY] = { get version() { throw new Error("service boom"); } };
	assert.equal(resolveMimicService(holder, "A"), undefined);
	for (const invalid of [null, false, 42, "nope"]) {
		assert.equal(resolveMimicService(invalid, "A"), undefined);
	}
});

test("default wrappers use ctx session id, keep A/B isolated across reload and shutdown", async () => {
	const serviceFor = (key) => createRewriteService({
		activeProfile: () => key,
		inactiveReason: () => "off",
		applyHeaders: (headers) => { headers["x-session"] = key; },
		applyPayload: (payload) => ({ ...payload, session: key }),
	});
	const a = serviceFor("A");
	const b = serviceFor("B");
	publishRewriteService(a, "A");
	publishRewriteService(b, "B");
	const ctxA = { sessionManager: { getSessionId: () => "A" } };
	const ctxB = { sessionManager: { getSessionId: () => "B" } };
	const delegateA = fakeDelegate();
	const delegateB = fakeDelegate();
	const streamA = createRewritingStreamFn({ piSessionId: ctxA.sessionManager.getSessionId(), delegate: delegateA });
	const streamB = createRewritingStreamFn({ piSessionId: ctxB.sessionManager.getSessionId(), delegate: delegateB });
	streamA(MODEL, { messages: [] }, options());
	streamB(MODEL, { messages: [] }, options());
	const sentA = delegateA.calls[0].options;
	const sentB = delegateB.calls[0].options;
	assert.equal(sentA.headers["x-session"], "A");
	assert.equal(sentB.headers["x-session"], "B");

	const nextA = serviceFor("A-reloaded");
	publishRewriteService(nextA, "A");
	clearRewriteService(a, "A");
	assert.deepEqual(await sentB.onPayload({ keep: true }, MODEL), { keep: true, session: "B" });
	assert.deepEqual(await sentA.onPayload({ keep: true }, MODEL), { keep: true, session: "A" });
	streamA(MODEL, { messages: [] }, options());
	assert.equal(delegateA.calls[1].options.headers["x-session"], "A-reloaded");
	assert.deepEqual(await delegateA.calls[1].options.onPayload({}, MODEL), { session: "A-reloaded" });

	clearRewriteService(nextA, "A");
	const original = options();
	streamA(MODEL, { messages: [] }, original);
	assert.equal(delegateA.calls[2].options, original, "missing A must not borrow B");
	assert.equal(activeMimicProfile(undefined, "A"), null);
	assert.equal(activeMimicProfile(undefined, "B"), "B");
	assert.equal(activeMimicProfile(), null, "unscoped compact-model must not pick another session");

	const unscopedDelegate = fakeDelegate();
	createRewritingStreamFn({ delegate: unscopedDelegate })(MODEL, {}, original);
	assert.equal(unscopedDelegate.calls[0].options, original);
});

test("default explicit-session wrapper remains compatible with legacy v1 singleton publishers", async () => {
	const service = fakeService();
	publishRewriteService(service);
	const delegate = fakeDelegate();
	const stream = createRewritingStreamFn({ piSessionId: "A", delegate });
	stream(MODEL, {}, options());
	assert.equal(delegate.calls[0].options.headers["user-agent"], "codex_cli_rs/0.144.4");
	assert.deepEqual(await delegate.calls[0].options.onPayload({}, MODEL), { prompt_cache_key: "sess-1" });
	assert.equal(activeMimicProfile(undefined, "A"), "codex");
	assert.equal(activeMimicProfile(), "codex");
});

test("per-invocation snapshot keeps profile/session/turn consistent through async payload hooks", async () => {
	let state = { profile: "codex", session: "A" };
	let snapshots = 0;
	let resolves = 0;
	const liveEvents = [];
	const capturedEvents = [];
	const liveHooks = {
		activeProfile: () => { liveEvents.push("active"); return state.profile; },
		inactiveReason: () => "off",
		applyHeaders: () => { liveEvents.push("headers"); },
		applyPayload: (payload) => { liveEvents.push("payload"); return payload; },
		snapshot() {
			const { profile, session } = state;
			const turn = `request-${++snapshots}`;
			return {
				activeProfile: () => profile,
				inactiveReason: () => "off",
				applyHeaders: (headers) => {
					capturedEvents.push(["headers", turn]);
					Object.assign(headers, { "x-profile": profile, "x-session": session, "x-turn": turn });
				},
				applyPayload: (payload) => {
					capturedEvents.push(["payload", turn]);
					return { ...payload, profile, session, turn };
				},
			};
		},
	};
	let published = createRewriteService(liveHooks);
	const delegate = fakeDelegate();
	const stream = createRewritingStreamFn({
		resolveService: () => { resolves++; return published; },
		delegate,
	});
	let release;
	const waiting = new Promise((resolve) => { release = resolve; });
	const firstOptions = {
		...options(),
		onPayload: async (payload) => {
			await waiting;
			return { ...payload, previous: true };
		},
	};
	stream(MODEL, {}, firstOptions);
	stream(MODEL, {}, options());
	const [first, second] = delegate.calls.map((call) => call.options);
	assert.equal(first.headers["x-turn"], "request-1");
	assert.equal(second.headers["x-turn"], "request-2");
	assert.equal(firstOptions.headers["x-turn"], undefined, "caller options stay untouched");

	const firstPayload = first.onPayload({ keep: true }, MODEL);
	state = { profile: "claude-code", session: "B" };
	published = fakeService({ activeProfile: () => null });
	release();
	assert.deepEqual(await second.onPayload({}, MODEL), {
		profile: "codex", session: "A", turn: "request-2",
	});
	assert.deepEqual(await firstPayload, {
		keep: true, previous: true, profile: "codex", session: "A", turn: "request-1",
	});
	assert.deepEqual(capturedEvents, [
		["headers", "request-1"], ["headers", "request-2"],
		["payload", "request-2"], ["payload", "request-1"],
	]);
	assert.deepEqual(liveEvents, [], "headers/body/activation use only captured hooks");
	assert.equal(resolves, 2);
	assert.equal(snapshots, 2, "exactly one snapshot per stream invocation, none during onPayload");
});

test("snapshot active profile controls rewriting; status does not snapshot or mint request ids", () => {
	let snapshots = 0;
	const captured = fakeService({ activeProfile: () => null });
	const published = fakeService({ snapshot: () => { snapshots++; return captured; } });
	assert.equal(activeMimicProfile(() => published), "codex");
	assert.equal(snapshots, 0);
	const delegate = fakeDelegate();
	const original = options();
	createRewritingStreamFn({ resolveService: () => published, delegate })(MODEL, {}, original);
	assert.equal(delegate.calls[0].options, original);
	assert.equal(snapshots, 1);
	assert.deepEqual(published.events, []);
	assert.deepEqual(captured.events, []);
});

test("optional snapshot returning nullish falls back to the original v1 service", () => {
	for (const value of [undefined, null]) {
		const published = fakeService({ snapshot: () => value });
		const delegate = fakeDelegate();
		createRewritingStreamFn({ resolveService: () => published, delegate })(MODEL, {}, options());
		assert.equal(delegate.calls[0].options.headers["user-agent"], "codex_cli_rs/0.144.4");
		assert.equal(published.events.length, 1);
	}
});

test("snapshot/resolver failure passes through once, without using live rewrite hooks", () => {
	const published = fakeService({ snapshot: () => { throw new Error("snapshot boom"); } });
	const delegate = fakeDelegate();
	const original = options();
	createRewritingStreamFn({ resolveService: () => published, delegate })(MODEL, {}, original);
	createRewritingStreamFn({ resolveService: () => { throw new Error("resolve boom"); }, delegate })(MODEL, {}, original);
	assert.equal(delegate.calls.length, 2);
	for (const call of delegate.calls) assert.equal(call.options, original);
	assert.deepEqual(published.events, []);
});

test("delegate exceptions are not mistaken for rewrite failures or retried", () => {
	for (const service of [undefined, fakeService({ activeProfile: () => null }), fakeService()]) {
		let calls = 0;
		const stream = createRewritingStreamFn({
			resolveService: () => service,
			delegate: () => { calls++; throw new Error("delegate boom"); },
		});
		assert.throws(() => stream(MODEL, {}, options()), /delegate boom/);
		assert.equal(calls, 1);
	}
});
