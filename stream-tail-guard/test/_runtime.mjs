import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PROVIDER = "request-runtime-offline";
export const CONTEXT = { messages: [{ role: "user", content: "offline request", timestamp: 1 }] };
export const model = (api = "openai-completions", id = "chat") => ({
	id, name: id, api, provider: PROVIDER, baseUrl: "https://request-runtime.invalid/v1",
	reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 64,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

export function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

export async function bounded(promise, label, ms = 4_000) {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms); }),
		]);
	} finally { clearTimeout(timer); }
}

export function assistant(requestModel = model(), stopReason = "stop") {
	return {
		role: "assistant", content: [{ type: "text", text: "offline answer" }],
		api: requestModel.api, provider: requestModel.provider, model: requestModel.id,
		stopReason, timestamp: 1,
		usage: {
			input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** A result-only stream makes ownership and cleanup assertions independent of SDK internals. */
export function unitRuntime() {
	const calls = [];
	const runtime = {
		streamSimple(requestModel, context, options) {
			assert.equal(this, runtime, "preserve the runtime method receiver");
			const completion = deferred();
			const stream = { result: () => completion.promise };
			calls.push({ model: requestModel, context, options, stream, ...completion });
			return stream;
		},
	};
	return { runtime, calls, original: runtime.streamSimple };
}

export function unitSession(runtime, manager = { getSessionId: () => "same-id" }) {
	const parent = new AbortController();
	const agent = { signal: parent.signal, onPayload: (payload) => payload, streamFunction() {} };
	const session = { sessionManager: manager, modelRuntime: runtime, agent };
	return {
		session, manager, parent, agent,
		options: (extra = {}) => ({ signal: agent.signal, onPayload: agent.onPayload, sessionId: manager.getSessionId?.(), ...extra }),
	};
}

// Resolve before the test changes HOME. A parent node_modules may contain an
// older SDK than the running harness (1.0.4 vs 1.7.0 in the development image).
function resolveSdk() {
	for (const base of [
		`${process.env.HOME}/.local/lib/node_modules/@agegr/pi-web/node_modules`,
		`${process.env.HOME}/.local/lib/node_modules`,
		`${process.env.HOME}/.pi/agent/npm/node_modules`,
	]) {
		const entry = join(base, "@earendil-works/pi-coding-agent/dist/index.js");
		if (existsSync(entry)) return pathToFileURL(realpathSync(entry)).href;
	}
	return import.meta.resolve("@earendil-works/pi-coding-agent");
}

function resolveAi(sdkUrl, subpath) {
	const require = createRequire(sdkUrl);
	for (const base of require.resolve.paths("@earendil-works/pi-ai") ?? []) {
		const dir = join(base, "@earendil-works/pi-ai");
		const manifest = join(dir, "package.json");
		if (!existsSync(manifest)) continue;
		const pkg = JSON.parse(readFileSync(manifest, "utf8"));
		const entry = pkg.exports[subpath];
		return pathToFileURL(join(dir, typeof entry === "string" ? entry : entry.import)).href;
	}
	throw new Error(`Cannot resolve SDK pi-ai ${subpath}`);
}

/** Only temporary directories, in-memory credentials, and explicit offline transports. */
export async function offlineSdk(t, sdkUrl = resolveSdk()) {
	const root = mkdtempSync(join(tmpdir(), "stream-tail-runtime-"));
	const names = ["HOME", "PI_CODING_AGENT_DIR", "PI_OFFLINE"];
	const previous = new Map(names.map((name) => [name, process.env[name]]));
	process.env.HOME = join(root, "home");
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	process.env.PI_OFFLINE = "1";
	mkdirSync(process.env.HOME);
	mkdirSync(process.env.PI_CODING_AGENT_DIR);
	let networkCalls = 0;
	const forbidden = () => {
		networkCalls++;
		throw new Error("request-runtime tests forbid external fetch, HTTP, TCP and TLS");
	};
	for (const [target, methods] of [
		[globalThis, ["fetch"]], [http, ["request", "get"]], [https, ["request", "get"]],
		[net, ["connect", "createConnection"]], [tls, ["connect"]],
	]) for (const name of methods) t.mock.method(target, name, forbidden);
	t.after(() => {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
		assert.equal(networkCalls, 0, "no external network attempts");
	});
	const sdk = await import(sdkUrl);
	// AuthStorage is internal in Pi 1.7; importing its module does not open a file.
	const { AuthStorage } = await import(new URL("./core/auth-storage.js", sdkUrl));
	const compat = await import(resolveAi(sdkUrl, "./compat"));
	const ai = await import(resolveAi(sdkUrl, "."));
	let serial = 0;
	return {
		...sdk, compat, ai, root, sdkUrl,
		async runtime(st, config = {}) {
			const runtime = await sdk.ModelRuntime.create({
				credentials: AuthStorage.inMemory(), modelsPath: null,
				refreshOnCreate: false, allowModelNetwork: false,
			});
			st.after(() => runtime.settleCredentialWrites());
			runtime.registerProvider(PROVIDER, {
				name: "Offline request runtime", api: "openai-completions",
				baseUrl: model().baseUrl,
				models: [model(), model("openai-responses", "responses")],
				...config,
			});
			await runtime.setRuntimeApiKey(PROVIDER, "synthetic-runtime-key");
			assert.equal(runtime.getError(), undefined);
			return runtime;
		},
		async session(st, runtime, { middleware, key = Symbol("sdk owner"), manager, settings = {}, factories = [] } = {}) {
			const cwd = join(root, `workspace-${++serial}`);
			const agentDir = join(cwd, "agent");
			mkdirSync(agentDir, { recursive: true });
			const settingsManager = sdk.SettingsManager.inMemory({
				packages: [], extensions: [], skills: [], defaultProjectTrust: "never",
				cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 64 },
				retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } }, ...settings,
			});
			const bindings = [];
			const errors = [];
			const starts = [];
			const loader = new sdk.DefaultResourceLoader({
				cwd, agentDir, settingsManager,
				noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				systemPrompt: "Offline test. Return a short answer without tools.", appendSystemPrompt: [],
				extensionFactories: [(pi) => {
					pi.on("session_start", (_event, ctx) => {
						starts.push(ctx.sessionManager);
						if (middleware) {
							const binding = middleware(ctx.sessionManager, key);
							bindings.push(binding);
							assert.equal(binding.installed, true, binding.reason);
						}
					});
				}, ...factories],
			});
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			const sessionManager = manager ?? sdk.SessionManager.inMemory(cwd);
			const { session } = await sdk.createAgentSession({
				cwd, agentDir, modelRuntime: runtime, model: runtime.getModel(PROVIDER, "chat"),
				thinkingLevel: "off", settingsManager, sessionManager, resourceLoader: loader, noTools: "all",
			});
			st.after(async () => {
				try { await bounded(session.abort(), "SDK teardown abort"); }
				finally {
					for (const binding of bindings) binding.dispose();
					session.dispose();
				}
				assert.deepEqual(errors, [], "no swallowed extension handler errors");
			});
			assert.ok(session instanceof sdk.AgentSession);
			return {
				session, manager: sessionManager, loader, bindings, starts, errors,
				bind: () => session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) }),
				prompt: (text = "offline request") => bounded(session.prompt(text), "SDK prompt"),
			};
		},
	};
}

export function sseResponse(api = "openai-completions") {
	const event = (data) => `data: ${JSON.stringify(data)}\n\n`;
	const text = api === "openai-responses" ? [
		{ type: "response.created", response: { id: "resp_offline" } },
		{ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_offline", role: "assistant", content: [] } },
		{ type: "response.output_text.delta", output_index: 0, item_id: "msg_offline", delta: "offline answer" },
		{ type: "response.completed", response: { id: "resp_offline", status: "completed", output: [], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } },
	].map(event).join("") : [
		event({ id: "chat_offline", choices: [{ index: 0, delta: { role: "assistant", content: "offline answer" }, finish_reason: null }] }),
		event({ id: "chat_offline", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }),
		"data: [DONE]\n\n",
	].join("");
	return new Response(text, { status: 200, headers: { "content-type": "text/event-stream", "x-offline-response": "yes" } });
}

/** Real SDK event stream; only the provider output is synthetic. */
export function syntheticProvider(compat, { hold = false } = {}) {
	const requests = [];
	const arrivals = [];
	const errors = [];
	return {
		requests, errors,
		started(count) {
			while (arrivals.length < count) arrivals.push(deferred());
			return Promise.all(arrivals.slice(0, count).map((arrival) => arrival.promise));
		},
		streamSimple(requestModel, context, options = {}) {
			const stream = compat.createAssistantMessageEventStream();
			const request = { model: requestModel, context, options, started: deferred() };
			const index = requests.length;
			requests.push(request);
			arrivals[index] ??= deferred();
			queueMicrotask(async () => {
				try {
					await options.onPayload?.({ offline: true }, requestModel);
					const partial = assistant(requestModel);
					stream.push({ type: "start", partial });
					request.started.resolve();
					arrivals[index].resolve();
					if (hold) await new Promise((resolve) => {
						if (options.signal?.aborted) resolve();
						else options.signal.addEventListener("abort", resolve, { once: true });
					});
					const message = assistant(requestModel, options.signal?.aborted ? "aborted" : "stop");
					if (message.stopReason === "aborted") stream.push({ type: "error", reason: "aborted", error: message });
					else stream.push({ type: "done", reason: "stop", message });
					stream.end();
				} catch (error) {
					errors.push(error);
					stream.push({ type: "error", reason: "error", error: { ...assistant(requestModel, "error"), errorMessage: String(error) } });
					stream.end();
				}
			});
			return stream;
		},
	};
}
