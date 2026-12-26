/**
 * rewrite-service contract tests.
 *
 * Loaded through jiti (see test loader note below) because this Node build has
 * no `--experimental-strip-types`. Run: `npm run test:service`.
 *
 * These cover the cross-extension contract that compact-model consumes:
 * versioned shape, fail-open behavior, keyed ownership, and request snapshots.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const {
	REWRITE_SERVICE_KEY,
	REWRITE_SERVICE_REGISTRY_KEY,
	createRewriteService,
	publishRewriteService,
	clearRewriteService,
	resolveRewriteService,
} = await jiti.import("./rewrite-service.ts");

// Registry tests must neither inherit nor leak another test/host's services.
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

const hooks = (overrides = {}) => {
	const events = [];
	const h = {
		activeProfile: () => "codex",
		inactiveReason: () => "active=off",
		applyHeaders: (headers) => {
			events.push("headers");
			headers["user-agent"] = "codex_cli_rs/0.144.4";
		},
		applyPayload: (payload) => {
			events.push("payload");
			return { ...payload, prompt_cache_key: "sess" };
		},
		...overrides,
	};
	h.events = events;
	return h;
};

test("未启用 profile → skip 原因透出，headers 不变", () => {
	const service = createRewriteService(hooks({ activeProfile: () => null }));
	const headers = { a: "1" };
	const outcome = service.rewriteHeaders(headers, { provider: "p", api: "a", id: "i" });
	assert.deepEqual(outcome, { profile: null, skipped: "active=off" });
	assert.deepEqual(headers, { a: "1" });

	const patch = service.patchPayload({ x: 1 }, { provider: "p", api: "a", id: "i" });
	assert.equal(patch.profile, null);
	assert.deepEqual(patch.payload, { x: 1 });
});

test("mutations reject inactive profiles, missing ownership and mismatched managers", () => {
	const manager = {};
	let calls = 0;
	const rotateIdentity = () => { calls++; return { rotated: true }; };
	const legacy = createRewriteService(hooks({ rotateIdentity }));
	assert.equal(legacy.rotateSessionIdentity, undefined);
	const service = createRewriteService(hooks({
		ownsSession: current => current === manager,
		activeProfile: () => null,
		rotateIdentity,
	}));
	assert.match(service.rotateSessionIdentity({}).reason, /owner mismatch/);
	assert.match(service.rotateSessionIdentity().reason, /owner mismatch/);
	assert.deepEqual(service.rotateSessionIdentity(manager), { rotated: false, reason: "active=off" });
	assert.equal(calls, 0);
});

test("启用时改写 headers / payload，并按顺序执行", () => {
	const h = hooks();
	const service = createRewriteService(h);
	const headers = {};
	assert.deepEqual(service.rewriteHeaders(headers, { provider: "p", api: "a", id: "i" }), { profile: "codex" });
	assert.equal(headers["user-agent"], "codex_cli_rs/0.144.4");

	const patch = service.patchPayload({ x: 1 }, { provider: "p", api: "a", id: "i" });
	assert.equal(patch.profile, "codex");
	assert.deepEqual(patch.payload, { x: 1, prompt_cache_key: "sess" });
	assert.deepEqual(h.events, ["headers", "payload"]);
});

test("非对象 payload 原样返回，仍视为已启用", () => {
	const h = hooks();
	const service = createRewriteService(h);
	for (const value of [null, "text", 42, undefined]) {
		const patch = service.patchPayload(value, { provider: "", api: "", id: "" });
		assert.equal(patch.profile, "codex");
		assert.equal(patch.payload, value);
	}
	assert.deepEqual(h.events, [], "非对象不应触发改写");
});

test("改写抛错被兜住：请求可继续，payload 原样", () => {
	const h = hooks({
		applyHeaders: () => {
			throw new Error("header boom");
		},
		applyPayload: () => {
			throw new Error("body boom");
		},
	});
	const service = createRewriteService(h);
	assert.deepEqual(service.rewriteHeaders({}, { provider: "", api: "", id: "" }), {
		profile: null,
		skipped: "header rewrite failed: header boom",
	});
	const patch = service.patchPayload({ keep: true }, { provider: "", api: "", id: "" });
	assert.equal(patch.profile, null);
	assert.deepEqual(patch.payload, { keep: true });
	assert.match(patch.skipped, /body rewrite failed: body boom/);
});

test("hooks 自身抛错也被兜住（activeProfile/inactiveReason）", () => {
	const service = createRewriteService(
		hooks({
			activeProfile: () => {
				throw new Error("cfg boom");
			},
			inactiveReason: () => {
				throw new Error("reason boom");
			},
		}),
	);
	assert.equal(service.activeProfile(), null);
	assert.deepEqual(service.rewriteHeaders({}, { provider: "", api: "", id: "" }), {
		profile: null,
		skipped: "inactive",
	});
});

test("publish/clear 所有权：不删除继任实例的服务", () => {
	const first = createRewriteService(hooks());
	const second = createRewriteService(hooks());

	publishRewriteService(first);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], first);

	publishRewriteService(second);
	clearRewriteService(first);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], second, "旧实例不得清除新实例的服务");

	clearRewriteService(second);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], undefined);
});

test("契约形状：version=1 且三个方法齐全，snapshot 可选", () => {
	const service = createRewriteService(hooks());
	assert.equal(service.version, 1);
	for (const method of ["activeProfile", "rewriteHeaders", "patchPayload"]) {
		assert.equal(typeof service[method], "function", method);
	}
	assert.equal(service.snapshot, undefined, "旧 hooks 不增加 snapshot 要求");
});

test("session registry: A/B resolve their own service while v1 keeps a singleton", () => {
	const a = createRewriteService(hooks({ activeProfile: () => "profile-A" }));
	const b = createRewriteService(hooks({ activeProfile: () => "profile-B" }));
	assert.equal(resolveRewriteService("A"), undefined);
	assert.equal(globalThis[REWRITE_SERVICE_REGISTRY_KEY], undefined, "registry is lazy");

	publishRewriteService(a, "A");
	publishRewriteService(b, "B");
	assert.ok(globalThis[REWRITE_SERVICE_REGISTRY_KEY] instanceof Map);
	assert.equal(resolveRewriteService("A"), a);
	assert.equal(resolveRewriteService("B"), b);
	assert.equal(resolveRewriteService("missing"), undefined);
	assert.equal(resolveRewriteService(), b, "old consumers retain the v1 singleton");
	assert.equal(globalThis[REWRITE_SERVICE_KEY], b);

	clearRewriteService(a, "A");
	assert.equal(resolveRewriteService("A"), undefined, "must not borrow B after A shuts down");
	assert.equal(resolveRewriteService("B"), b);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], b);
	clearRewriteService(b, "B");
	assert.equal(globalThis[REWRITE_SERVICE_KEY], undefined);
	assert.equal(globalThis[REWRITE_SERVICE_REGISTRY_KEY].size, 0, "keep isolation marker");
});

test("keyed clear: stale owners, wrong keys, and unkeyed clear cannot remove session services", () => {
	const oldA = createRewriteService(hooks());
	const a = createRewriteService(hooks());
	const b = createRewriteService(hooks());
	publishRewriteService(oldA, "A");
	publishRewriteService(b, "B");
	publishRewriteService(a, "A");

	clearRewriteService(oldA, "A");
	clearRewriteService(a, "B");
	clearRewriteService(a, "missing");
	clearRewriteService(a);
	assert.equal(resolveRewriteService("A"), a);
	assert.equal(resolveRewriteService("B"), b);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], a);

	clearRewriteService(a, "A");
	assert.equal(resolveRewriteService("A"), undefined);
	assert.equal(resolveRewriteService("B"), b);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], b, "remaining owner supports legacy consumers");
	clearRewriteService(oldA, "A");
	assert.equal(globalThis[REWRITE_SERVICE_KEY], b);
});

test("same service at two keys: clearing one does not remove the other", () => {
	const service = createRewriteService(hooks());
	publishRewriteService(service, "A");
	publishRewriteService(service, "B");
	clearRewriteService(service, "B");
	assert.equal(resolveRewriteService("B"), undefined);
	assert.equal(resolveRewriteService("A"), service);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], service);
	clearRewriteService(service);
	assert.equal(resolveRewriteService("A"), service);
	clearRewriteService(service, "A");
	assert.equal(globalThis[REWRITE_SERVICE_KEY], undefined);
});

test("unstarted factories cannot replace a session-owned service", () => {
	const factory1 = createRewriteService(hooks());
	const factory2 = createRewriteService(hooks());
	const a = createRewriteService(hooks());
	const b = createRewriteService(hooks());
	publishRewriteService(factory1);
	publishRewriteService(factory2);
	assert.equal(resolveRewriteService(), factory2, "legacy last-publisher-wins before sessions start");

	publishRewriteService(a, "A");
	publishRewriteService(factory1);
	publishRewriteService(factory2);
	clearRewriteService(factory2);
	assert.equal(resolveRewriteService("A"), a);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], a);

	publishRewriteService(b, "B");
	publishRewriteService(factory1);
	assert.equal(resolveRewriteService("A"), a);
	assert.equal(resolveRewriteService("B"), b);
	assert.equal(globalThis[REWRITE_SERVICE_KEY], b);
});

test("legacy fallback only without a registry, never with an empty or malformed registry", () => {
	const legacy = createRewriteService(hooks());
	publishRewriteService(legacy);
	assert.equal(resolveRewriteService("A"), legacy, "compatible with old unkeyed publishers");

	const a = createRewriteService(hooks());
	publishRewriteService(a, "A");
	clearRewriteService(a, "A");
	publishRewriteService(legacy);
	assert.equal(resolveRewriteService(), legacy);
	assert.equal(resolveRewriteService("A"), undefined, "empty registry still forbids fallback");
	for (const registry of [null, undefined, {}, "nope"]) {
		globalThis[REWRITE_SERVICE_REGISTRY_KEY] = registry;
		assert.equal(resolveRewriteService("A"), undefined, "malformed registry must not use singleton");
	}
});

test("resolver validates legacy/keyed v1 services and contains getter failures", () => {
	const valid = createRewriteService(hooks());
	for (const candidate of [null, "nope", { ...valid, version: 99 }, { version: 1 }]) {
		globalThis[REWRITE_SERVICE_KEY] = candidate;
		assert.equal(resolveRewriteService(), undefined);
		globalThis[REWRITE_SERVICE_REGISTRY_KEY] = new Map([["A", candidate], ["B", valid]]);
		assert.equal(resolveRewriteService("A"), undefined);
		assert.equal(resolveRewriteService("B"), valid);
	}
	Object.defineProperty(globalThis, REWRITE_SERVICE_REGISTRY_KEY, {
		configurable: true,
		get() { throw new Error("registry boom"); },
	});
	assert.equal(resolveRewriteService("A"), undefined);
});

test("snapshot is lazy, wraps captured hooks recursively, and preserves the v1 safety surface", () => {
	let snapshots = 0;
	let profile = "A";
	const capturedHooks = (key) => hooks({
		activeProfile: () => key,
		applyHeaders: (headers) => { headers["x-session"] = key; },
		applyPayload: (payload) => ({ ...payload, session: key }),
	});
	const root = hooks({
		activeProfile: () => profile,
		snapshot() {
			assert.equal(this, root, "snapshot hook retains its receiver");
			snapshots++;
			const captured = profile;
			return { ...capturedHooks(captured), snapshot: () => capturedHooks(`${captured}-nested`) };
		},
	});
	const service = createRewriteService(root);
	assert.equal(snapshots, 0);
	assert.equal(typeof service.snapshot, "function");

	const request = service.snapshot();
	profile = "B";
	const info = { provider: "p", api: "a", id: "i" };
	const headers = {};
	assert.deepEqual(request.rewriteHeaders(headers, info), { profile: "A" });
	assert.deepEqual(headers, { "x-session": "A" });
	assert.deepEqual(request.patchPayload({ keep: true }, info), {
		profile: "A", payload: { keep: true, session: "A" },
	});
	assert.equal(request.version, 1);
	assert.equal(request.activeProfile(), "A");
	assert.equal(request.snapshot().activeProfile(), "A-nested", "captured hooks may also snapshot");
	assert.equal(service.snapshot().activeProfile(), "B");
	assert.equal(snapshots, 2, "no eager/recursive snapshot calls during construction");
});

test("snapshot-created services retain failure containment; snapshot acquisition failures propagate", () => {
	const service = createRewriteService(hooks({
		snapshot: () => hooks({ applyHeaders: () => { throw new Error("captured boom"); } }),
	}));
	assert.deepEqual(service.snapshot().rewriteHeaders({}, { provider: "", api: "", id: "" }), {
		profile: null, skipped: "header rewrite failed: captured boom",
	});
	const broken = createRewriteService(hooks({ snapshot: () => { throw new Error("snapshot boom"); } }));
	assert.throws(() => broken.snapshot(), /snapshot boom/, "consumer can fail open without using live hooks");
});
