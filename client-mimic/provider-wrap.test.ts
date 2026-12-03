import { test } from "node:test";
import assert from "node:assert/strict";
import { applyClaudeCodeBodyPatch, type ClaudeCodeWrapOptions } from "./claude-cc-body-fix.ts";
import {
	createClaudeCodeStreamSimpleWrapper,
	createClaudeCodeWrapperSync,
	registerClaudeCodeWrappers,
	type WrapperModelRegistry,
	type WrapperOptions,
} from "./provider-wrap.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { normalizeContext } from "@earendil-works/pi-ai";
import { DEFAULT_PROFILES } from "./config.ts";

const baseOpts: ClaudeCodeWrapOptions = {
	deviceId: "dev-123",
	sessionId: "sess-abc",
	ensureMetadataUserId: true,
	prependBillingSystem: true,
	version: "2.1.198",
	enforceThinkingIdentity: true,
};

test("injects output_config when thinking is disabled (compaction with thinkingLevel=off)", () => {
	// Simulate what buildParams produces when thinkingEnabled=false and
	// model.thinkingLevelMap.off !== null: a disabled thinking block, no
	// output_config. This is the exact compaction failure shape.
	const params = {
		model: "claude-opus-5-thinking",
		messages: [],
		max_tokens: 8192,
		stream: true,
		system: [{ type: "text", text: "Summarize the conversation." }],
		thinking: { type: "disabled" },
	};
	const out = applyClaudeCodeBodyPatch(params, baseOpts);
	assert.ok(out, "should return a patched object");
	assert.equal((out as { thinking: { type: string } }).thinking.type, "adaptive");
	assert.deepEqual((out as { output_config: unknown }).output_config, { effort: "high" });
	// metadata.user_id should be set
	assert.match(
		(out as { metadata: { user_id: string } }).metadata.user_id,
		/"device_id":"dev-123"/,
	);
});

test("injects both thinking and output_config when neither present", () => {
	const params = {
		model: "claude-opus-5-thinking",
		messages: [],
		max_tokens: 8192,
		stream: true,
	};
	const out = applyClaudeCodeBodyPatch(params, baseOpts);
	assert.ok(out);
	assert.equal((out as { thinking: { type: string } }).thinking.type, "adaptive");
	assert.deepEqual((out as { output_config: unknown }).output_config, { effort: "high" });
});

test("does not overwrite existing output_config", () => {
	const params = {
		model: "claude-opus-5-thinking",
		messages: [],
		max_tokens: 8192,
		stream: true,
		thinking: { type: "adaptive", display: "summarized" },
		output_config: { effort: "max" },
	};
	const out = applyClaudeCodeBodyPatch(params, baseOpts);
	// out may be undefined if nothing else changed, but thinking+output_config
	// must be untouched. metadata/billing will change it though.
	if (out) {
		assert.deepEqual((out as { output_config: unknown }).output_config, { effort: "max" });
		assert.deepEqual((out as { thinking: unknown }).thinking, {
			type: "adaptive",
			display: "summarized",
		});
	} else {
		// nothing changed — fine, but then originals are intact by definition
		assert.deepEqual(params.output_config, { effort: "max" });
	}
});

test("prepends billing system block only once", () => {
	const params = {
		model: "claude-opus-5-thinking",
		messages: [],
		max_tokens: 8192,
		stream: true,
		system: "You are helpful.",
		thinking: { type: "adaptive", display: "summarized" },
		output_config: { effort: "high" },
	};
	const first = applyClaudeCodeBodyPatch(params, baseOpts);
	assert.ok(first);
	const sys = (first as { system: unknown }).system;
	assert.ok(Array.isArray(sys), "system should become an array");
	// First block is the billing header
	assert.match(
		(sys as Array<{ text: string }>)[0].text,
		/x-anthropic-billing-header: cc_version=2\.1\.198/,
	);
	// Running again on the patched result should be a no-op for billing
	const second = applyClaudeCodeBodyPatch(first as Record<string, unknown>, baseOpts);
	// metadata is already set, billing already present, thinking+output_config present
	// → should return undefined (no changes)
	assert.equal(second, undefined);
});

test("leaves payload unchanged when disabled flags are all off", () => {
	const opts: ClaudeCodeWrapOptions = {
		...baseOpts,
		ensureMetadataUserId: false,
		prependBillingSystem: false,
		enforceThinkingIdentity: false,
	};
	const params = {
		model: "claude-opus-5-thinking",
		messages: [],
		max_tokens: 8192,
		stream: true,
		thinking: { type: "disabled" },
	};
	const out = applyClaudeCodeBodyPatch(params, opts);
	assert.equal(out, undefined);
});

test("preserves existing metadata.user_id", () => {
	const params = {
		model: "claude-opus-5-thinking",
		messages: [],
		max_tokens: 8192,
		stream: true,
		metadata: { user_id: '{"device_id":"existing","account_uuid":"","session_id":"s"}' },
		thinking: { type: "adaptive" },
		output_config: { effort: "high" },
	};
	const out = applyClaudeCodeBodyPatch(params, baseOpts);
	// user_id should not be overwritten; but billing may still prepend → may change
	if (out) {
		assert.equal(
			(out as { metadata: { user_id: string } }).metadata.user_id,
			params.metadata.user_id,
		);
	}
});

test("wrapper snapshots identity per call, sees resets on the next call, and passes through when off", async () => {
	const optionsFor = (sessionId: string): WrapperOptions => ({
		...baseOpts,
		sessionId,
		deviceId: `device-${sessionId}`,
		forceIdentity: true,
		profile: DEFAULT_PROFILES["claude-code"],
		templateContext: { version: baseOpts.version, sessionId, uuid: () => "random" },
	});
	let active: WrapperOptions | null = optionsFor("old-session");
	const calls: any[] = [];
	const delegate = ((_model: unknown, _context: unknown, options: unknown) => {
		calls.push(options);
		return options;
	}) as any;
	const wrapper = createClaudeCodeStreamSimpleWrapper(() => active, delegate);
	const originalOptions = {
		headers: { "user-agent": "pi", "Anthropic-Beta": "existing-beta" },
		onPayload: async (payload: any) => ({ ...payload, preserved: true, metadata: { user_id: "stale" } }),
	};
	wrapper({}, {}, originalOptions);
	active = optionsFor("new-session");
	wrapper({}, {}, originalOptions);
	assert.equal(calls[0].headers["X-Claude-Code-Session-Id"], "old-session");
	assert.equal(calls[1].headers["X-Claude-Code-Session-Id"], "new-session");
	assert.equal(calls[1].headers["user-agent"], null);
	assert.equal(calls[1].headers["Anthropic-Beta"], null);
	assert.ok(calls[1].headers["anthropic-beta"].startsWith("existing-beta,"));
	for (const [index, sessionId] of ["old-session", "new-session"].entries()) {
		const payload = await calls[index].onPayload({}, {});
		assert.equal(payload.preserved, true);
		assert.equal(JSON.parse(payload.metadata.user_id).session_id, sessionId);
		assert.equal(JSON.parse(payload.metadata.user_id).device_id, `device-${sessionId}`);
	}
	// Compaction has no pre-existing onPayload and must still receive fresh IDs.
	wrapper({}, {}, {});
	const compact = await calls[2].onPayload({}, {});
	assert.equal(JSON.parse(compact.metadata.user_id).session_id, "new-session");
	assert.equal(compact.thinking.type, "adaptive");
	active = null;
	wrapper({}, {}, originalOptions);
	assert.equal(calls[3], originalOptions);
	assert.deepEqual(originalOptions.headers, { "user-agent": "pi", "Anthropic-Beta": "existing-beta" });
});

const wrapOpts: WrapperOptions = {
	...baseOpts,
	forceIdentity: true,
	profile: DEFAULT_PROFILES["claude-code"],
	templateContext: { version: baseOpts.version, sessionId: baseOpts.sessionId, uuid: () => "random" },
};
type RegisteredConfig = NonNullable<ReturnType<WrapperModelRegistry["getRegisteredProviderConfig"]>>;
type NativeProvider = NonNullable<ReturnType<WrapperModelRegistry["getRegisteredNativeProvider"]>>;

/** Pi's public contract: defined legacy fields merge; unregister clears both forms. */
function fakeProviders() {
	const configured = new Map<string, RegisteredConfig>();
	const native = new Map<string, NativeProvider>();
	const builtins = new Map<string, unknown>([
		["relay", { id: "relay", api: "openai-responses" }],
		["anthropic", { id: "anthropic", api: "anthropic-messages" }],
	]);
	const calls: Array<{ operation: "register" | "unregister"; id: string }> = [];
	let rejectNextRegister = false;
	let rejectNextUnregister = false;
	const registry: WrapperModelRegistry = {
		getRegisteredProviderConfig: (id) => configured.get(id),
		getRegisteredNativeProvider: (id) => native.get(id),
		getProvider: (id) => (native.get(id) ?? configured.get(id) ?? builtins.get(id)) as any,
	};
	const pi = {
		registerProvider(id: string, config: RegisteredConfig) {
			calls.push({ operation: "register", id });
			if (rejectNextRegister) { rejectNextRegister = false; throw new Error("registration rejected"); }
			native.delete(id);
			const merged = { ...configured.get(id) };
			for (const [key, value] of Object.entries(config)) {
				if (value !== undefined) Object.assign(merged, { [key]: value });
			}
			configured.set(id, merged);
		},
		unregisterProvider(id: string) {
			calls.push({ operation: "unregister", id });
			if (rejectNextUnregister) { rejectNextUnregister = false; throw new Error("unregister rejected"); }
			configured.delete(id);
			native.delete(id);
		},
	} as unknown as ExtensionAPI;
	return {
		pi, registry, configured, native, builtins, calls,
		rejectRegister: () => { rejectNextRegister = true; },
		rejectUnregister: () => { rejectNextUnregister = true; },
	};
}

function customConfig(): RegisteredConfig {
	return {
		name: "Custom relay",
		api: "openai-responses",
		baseUrl: "https://relay.invalid/v1",
		apiKey: "$RELAY_KEY",
		headers: { "X-Relay": "keep" },
		authHeader: true,
		models: [{
			id: "custom", name: "Custom", reasoning: true, input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4096,
		}],
		streamSimple: ((_model: unknown, _context: unknown, options: unknown) => options) as any,
		refreshModels: async () => [],
		oauth: {
			name: "Custom login",
			login: async () => ({ access: "access", refresh: "refresh", expires: 1 }),
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		},
	};
}

const emptySync = { wrapped: [], restored: [], skipped: [] };

test("registration captures and restores the full legacy config, including its original API/delegate", () => {
	const fake = fakeProviders();
	const original = customConfig();
	fake.configured.set("relay", original);
	const registration = registerClaudeCodeWrappers(fake.pi, [" relay ", "relay", ""], wrapOpts, fake.registry);
	assert.deepEqual(registration.wrapped, ["relay"]);
	assert.deepEqual(registration.skipped, []);
	const installed = fake.configured.get("relay")!;
	assert.equal(installed.api, "anthropic-messages");
	assert.notEqual(installed.streamSimple, original.streamSimple);
	assert.equal(installed.oauth, original.oauth);
	assert.equal(installed.refreshModels, original.refreshModels);
	assert.equal(installed.models, original.models);
	assert.equal(original.api, "openai-responses", "capture must not mutate original config");
	assert.deepEqual(registration.restore(), { restored: ["relay"], skipped: [] });
	assert.deepEqual(fake.configured.get("relay"), original);
	assert.equal(fake.configured.get("relay")!.streamSimple, original.streamSimple);
	assert.deepEqual(fake.calls.map((call) => call.operation), ["register", "unregister", "register"]);
	assert.deepEqual(registration.restore(), { restored: [], skipped: [] });
});

test("restores models.json/built-in dispatch by deleting the entire wrapper-only registration", () => {
	const fake = fakeProviders();
	const before = fake.registry.getProvider("relay");
	const registration = registerClaudeCodeWrappers(fake.pi, ["relay"], wrapOpts, fake.registry);
	assert.equal(fake.configured.get("relay")?.api, "anthropic-messages");
	registration.restore();
	assert.equal(fake.registry.getRegisteredProviderConfig("relay"), undefined);
	assert.equal(fake.registry.getProvider("relay"), before);
	assert.deepEqual(fake.calls.map((call) => call.operation), ["register", "unregister"]);
});

test("restores absent api/streamSimple fields instead of leaving defined merge overrides behind", () => {
	for (const original of [{ baseUrl: "https://relay.invalid", headers: { "X-Relay": "keep" } }, {}]) {
		const fake = fakeProviders();
		fake.configured.set("relay", original);
		const registration = registerClaudeCodeWrappers(fake.pi, ["relay"], wrapOpts, fake.registry);
		registration.restore();
		assert.deepEqual(fake.configured.get("relay"), original);
		assert.equal(Object.hasOwn(fake.configured.get("relay")!, "api"), false);
		assert.equal(Object.hasOwn(fake.configured.get("relay")!, "streamSimple"), false);
	}
});

test("skips native and unknown providers, and fails closed without a capture registry", () => {
	const fake = fakeProviders();
	const native = { id: "native", auth: {}, streamSimple: () => {} } as unknown as NativeProvider;
	fake.native.set("native", native);
	const result = registerClaudeCodeWrappers(fake.pi, ["native", "unknown"], wrapOpts, fake.registry);
	assert.deepEqual(result.wrapped, []);
	assert.deepEqual(result.skipped, ["native", "unknown"]);
	assert.equal(fake.native.get("native"), native);
	assert.deepEqual(registerClaudeCodeWrappers(fake.pi, ["relay"], wrapOpts).skipped, ["relay"]);
	assert.equal(fake.calls.length, 0);
});

test("restorer never removes a newer stream, api, native registration, or an already removed wrapper", () => {
	for (const replacement of ["stream", "api", "native", "removed"] as const) {
		const fake = fakeProviders();
		fake.configured.set("relay", customConfig());
		const result = registerClaudeCodeWrappers(fake.pi, ["relay"], wrapOpts, fake.registry);
		if (replacement === "stream") fake.pi.registerProvider("relay", { api: "openai-responses", streamSimple: (() => {}) as any });
		if (replacement === "api") fake.pi.registerProvider("relay", { api: "openai-completions" });
		if (replacement === "native") {
			fake.configured.delete("relay");
			fake.native.set("relay", { id: "relay" } as NativeProvider);
		}
		if (replacement === "removed") fake.pi.unregisterProvider("relay");
		const current = fake.registry.getProvider("relay");
		const callCount = fake.calls.length;
		assert.deepEqual(result.restore(), { restored: [], skipped: ["relay"] }, replacement);
		assert.equal(fake.registry.getProvider("relay"), current);
		assert.equal(fake.calls.length, callCount);
		assert.deepEqual(result.restore(), { restored: [], skipped: [] });
	}
});

test("restoration preserves unrelated overrides added while our stream is still owned", () => {
	for (const initial of [undefined, customConfig()]) {
		const fake = fakeProviders();
		if (initial) fake.configured.set("relay", initial);
		const result = registerClaudeCodeWrappers(fake.pi, ["relay"], wrapOpts, fake.registry);
		const changes = { name: "New name", headers: { "X-New": "later" }, baseUrl: "https://new.invalid" };
		fake.pi.registerProvider("relay", changes);
		assert.deepEqual(result.restore(), { restored: ["relay"], skipped: [] });
		assert.deepEqual(fake.configured.get("relay"), { ...initial, ...changes });
	}
});

test("sync restores dispatch immediately on Claude→Codex/off and reinstalls without nesting", () => {
	const fake = fakeProviders();
	const original = customConfig();
	fake.configured.set("relay", original);
	const sync = createClaudeCodeWrapperSync(fake.pi);
	let active: WrapperOptions | null = wrapOpts;
	const source = () => active;
	assert.deepEqual(sync(fake.registry, ["relay"], source), { ...emptySync, wrapped: ["relay"] });
	const first = fake.configured.get("relay")!.streamSimple;
	assert.deepEqual(sync(fake.registry, ["relay"], source), emptySync);
	assert.equal(fake.configured.get("relay")!.streamSimple, first);
	assert.equal(fake.calls.length, 1);
	active = null; // Codex/non-Claude profile or enabled=false.
	assert.deepEqual(sync(fake.registry, ["relay"], source), { ...emptySync, restored: ["relay"] });
	assert.deepEqual(fake.configured.get("relay"), original);
	assert.deepEqual(sync(fake.registry, ["relay"], source), emptySync);
	active = { ...wrapOpts, sessionId: "successor-session" };
	assert.deepEqual(sync(fake.registry, ["relay"], source), { ...emptySync, wrapped: ["relay"] });
	assert.notEqual(fake.configured.get("relay")!.streamSimple, first);
	assert.deepEqual(sync(fake.registry, [], null), { ...emptySync, restored: ["relay"] });
	assert.deepEqual(fake.configured.get("relay"), original);
});

test("sync diffs provider lists and swaps sources without re-registering", () => {
	const fake = fakeProviders();
	fake.configured.set("relay", customConfig());
	const sync = createClaudeCodeWrapperSync(fake.pi);
	sync(fake.registry, [" relay ", "relay", "anthropic"], wrapOpts);
	const installed = fake.configured.get("relay")!.streamSimple!;
	const marker = {};
	let stopBeforeDelegate = false;
	const sentinel = new Error("new source reached");
	const changedSource = () => {
		// Observe the source used by the installed stream without making HTTP calls.
		if (stopBeforeDelegate) throw sentinel;
		return { ...wrapOpts, sessionId: "new-session" };
	};
	assert.deepEqual(sync(fake.registry, ["relay"], changedSource), { ...emptySync, restored: ["anthropic"] });
	assert.equal(fake.configured.get("relay")!.streamSimple, installed);
	stopBeforeDelegate = true;
	const transcript = normalizeContext({ messages: [] });
	assert.throws(() => installed({} as any, transcript, {}), (err) => err === sentinel);
	assert.deepEqual(sync(fake.registry, [], null), { ...emptySync, restored: ["relay"] });
	assert.equal(fake.configured.get("relay")!.streamSimple!({} as any, transcript, marker as any), marker);
});

test("sync does not recapture somebody else's replacement on repeated active-setting updates", () => {
	const fake = fakeProviders();
	const sync = createClaudeCodeWrapperSync(fake.pi);
	sync(fake.registry, ["relay"], wrapOpts);
	fake.pi.registerProvider("relay", { api: "openai-responses", streamSimple: (() => {}) as any });
	const current = fake.configured.get("relay");
	const callCount = fake.calls.length;
	for (let i = 0; i < 2; i++) {
		assert.deepEqual(sync(fake.registry, ["relay"], wrapOpts), { ...emptySync, skipped: ["relay"] });
		assert.equal(fake.configured.get("relay"), current);
	}
	assert.deepEqual(sync(fake.registry, [], null), { ...emptySync, skipped: ["relay"] });
	assert.equal(fake.calls.length, callCount);
});

test("bookkeeping is registry-local; shutdown in an off successor session does not restore another registry", () => {
	const first = fakeProviders();
	const second = fakeProviders();
	let active = first;
	const pi = {
		registerProvider: (id: string, config: RegisteredConfig) => active.pi.registerProvider(id, config),
		unregisterProvider: (id: string) => active.pi.unregisterProvider(id),
	} as unknown as ExtensionAPI;
	const sync = createClaudeCodeWrapperSync(pi);
	sync(first.registry, ["relay"], wrapOpts);
	const firstInstalled = first.configured.get("relay");
	active = second;
	assert.deepEqual(sync(second.registry, ["relay"], null), emptySync);
	assert.equal(first.configured.get("relay"), firstInstalled);
	assert.equal(second.calls.length, 0);
	sync(second.registry, ["relay"], wrapOpts);
	sync(second.registry, [], null);
	assert.equal(first.configured.get("relay"), firstInstalled);
	active = first;
	sync(first.registry, [], null);
	assert.equal(first.configured.size, 0);
	assert.equal(second.configured.size, 0);
});

test("session shutdown restores a shared registry before an off successor or a new Claude instance", () => {
	const fake = fakeProviders();
	const original = customConfig();
	fake.configured.set("relay", original);
	const oldSync = createClaudeCodeWrapperSync(fake.pi);
	oldSync(fake.registry, ["relay"], () => wrapOpts);
	assert.deepEqual(oldSync(fake.registry, [], null), { ...emptySync, restored: ["relay"] });
	const offSync = createClaudeCodeWrapperSync(fake.pi);
	assert.deepEqual(offSync(fake.registry, ["relay"], () => null), emptySync);
	assert.deepEqual(fake.configured.get("relay"), original);
	const nextSync = createClaudeCodeWrapperSync(fake.pi);
	assert.deepEqual(nextSync(fake.registry, ["relay"], () => ({ ...wrapOpts, sessionId: "next-session" })), { ...emptySync, wrapped: ["relay"] });
	const nextInstalled = fake.configured.get("relay");
	assert.deepEqual(oldSync(fake.registry, [], null), emptySync, "old cleanup is idempotent after teardown");
	assert.equal(fake.configured.get("relay"), nextInstalled);
	assert.deepEqual(nextSync(fake.registry, [], null), { ...emptySync, restored: ["relay"] });
	assert.deepEqual(fake.configured.get("relay"), original);
});

test("failed installation never creates cleanup ownership and does not stop other providers", (t) => {
	const fake = fakeProviders();
	const original = customConfig();
	fake.configured.set("relay", original);
	fake.rejectRegister();
	t.mock.method(console, "error", () => {});
	const sync = createClaudeCodeWrapperSync(fake.pi);
	assert.deepEqual(sync(fake.registry, ["relay", "anthropic"], wrapOpts), { ...emptySync, wrapped: ["anthropic"], skipped: ["relay"] });
	assert.equal(fake.configured.get("relay"), original);
	assert.deepEqual(sync(fake.registry, [], null), { ...emptySync, restored: ["anthropic"] });
	assert.equal(fake.configured.get("relay"), original);
});

test("failed restoration retains its original config for retry without clobbering a newer owner", (t) => {
	t.mock.method(console, "error", () => {});
	for (const newerOwner of [false, true]) {
		const fake = fakeProviders();
		const original = customConfig();
		fake.configured.set("relay", original);
		const registration = registerClaudeCodeWrappers(fake.pi, ["relay"], wrapOpts, fake.registry);
		fake.rejectRegister(); // unregister succeeds, re-register fails.
		assert.deepEqual(registration.restore(), { restored: [], skipped: ["relay"] });
		assert.equal(fake.configured.get("relay"), undefined);
		if (newerOwner) {
			fake.pi.registerProvider("relay", { baseUrl: "https://new.invalid" });
			const current = fake.configured.get("relay");
			assert.deepEqual(registration.restore(), { restored: [], skipped: ["relay"] });
			assert.equal(fake.configured.get("relay"), current);
		} else {
			assert.deepEqual(registration.restore(), { restored: ["relay"], skipped: [] });
			assert.deepEqual(fake.configured.get("relay"), original);
		}
	}
	const fake = fakeProviders();
	const original = customConfig();
	fake.configured.set("relay", original);
	const registration = registerClaudeCodeWrappers(fake.pi, ["relay"], wrapOpts, fake.registry);
	fake.rejectUnregister();
	assert.deepEqual(registration.restore(), { restored: [], skipped: ["relay"] });
	assert.deepEqual(registration.restore(), { restored: ["relay"], skipped: [] });
	assert.deepEqual(fake.configured.get("relay"), original);
});
