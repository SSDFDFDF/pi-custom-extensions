/** Real SDK + Chat Completions adapter, both extension orders; only HTTP bytes are synthetic. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { bounded, deferred, offlineSdk, PROVIDER } from "./_runtime.mjs";
import { sse } from "./_sse.mjs";

// Resolve jiti before offlineSdk replaces HOME. Every local TS import, including
// kun-retry's transitive imports, goes through jiti on non-TypeScript Node builds.
const jitiCandidates = [
	join(process.env.HOME ?? "", ".local/lib/node_modules/@agegr/pi-web/node_modules/jiti/lib/jiti.mjs"),
	join(process.env.HOME ?? "", ".local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs"),
];
const JITI_URL = jitiCandidates.find(existsSync);
const encoder = new TextEncoder();
const chat = (delta, finish_reason = null) => sse(null, {
	id: "chat_joint", object: "chat.completion.chunk", model: "chat",
	choices: [{ index: 0, delta, finish_reason }],
});
const usage = () => sse(null, {
	id: "chat_joint", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
});
const DONE = "data: [DONE]\n\n";
const textAnswer = () => ({ chunks: [chat({ content: "joint success" }), chat({}, "stop"), usage(), DONE], end: "hang" });
const toolDelta = () => chat({ tool_calls: [{
	index: 0, id: "call_joint_once", type: "function", function: { name: "record_once", arguments: '{"value":"one"}' },
}] });
const assistants = (messages) => messages.filter((message) => message.role === "assistant");

// Pull-based transport preserves partial chunks before a deliberate socket
// failure. Hangs have no timer: guard closure or cancellation must release them.
function wireBody(plan, request) {
	let controller;
	let index = 0;
	let ended = false;
	const stream = new ReadableStream({
		start(value) { controller = value; },
		pull(value) {
			request.started.resolve();
			if (index < plan.chunks.length) value.enqueue(encoder.encode(plan.chunks[index++]));
			else if (plan.end === "error") {
				ended = true;
				value.error(Object.assign(new Error("synthetic socket failure ECONNRESET"), { code: "ECONNRESET" }));
			} else if (plan.end === "eof") { ended = true; value.close(); }
			else return new Promise(() => {});
		},
		cancel(reason) { ended = true; request.cancels++; request.cancelReason = reason; },
	}, { highWaterMark: 0 });
	request.close = () => { if (!ended) { ended = true; controller.close(); } };
	return stream;
}

test("stream-tail-guard + kun-retry: real offline SDK in both load orders", { timeout: 60_000 }, async (t) => {
	const previousTimeout = process.env.PI_RETRY_STALL_TIMEOUT_MS;
	delete process.env.PI_RETRY_STALL_TIMEOUT_MS;
	t.after(() => {
		if (previousTimeout === undefined) delete process.env.PI_RETRY_STALL_TIMEOUT_MS;
		else process.env.PI_RETRY_STALL_TIMEOUT_MS = previousTimeout;
	});
	const sdk = await offlineSdk(t);
	const { createJiti } = await import(JITI_URL ? pathToFileURL(JITI_URL).href : "jiti");
	// Both factories MUST patch the same SDK prototype used to construct sessions.
	// Ambient node_modules may contain an older SDK than the actual Pi host.
	const jiti = createJiti(import.meta.url, {
		alias: { "@earendil-works/pi-coding-agent": fileURLToPath(sdk.sdkUrl) },
		nativeModules: ["@earendil-works/pi-coding-agent"],
	});
	const load = (relative) => jiti.import(fileURLToPath(new URL(relative, import.meta.url)));
	const { default: guard } = await load("../index.ts");
	const { default: retry } = await load("../../kun-retry/index.ts");
	const { DEFAULT_CONFIG, saveConfig } = await load("../../kun-retry/config.ts");
	const { canSoftAbort } = await load("../../kun-retry/soft-abort.ts");
	const { resolveSession, forgetSession } = await load("../../kun-retry/session-registry.ts");
	const { canAbortRequest } = await load("../../shared/request-control.ts");
	const sdkRequire = createRequire(sdk.sdkUrl);
	const { Type } = await import(pathToFileURL(sdkRequire.resolve("typebox")).href);
	const originalSessionAbort = sdk.AgentSession.prototype.abort;
	let fixtureNumber = 0;
	const orderResults = [];
	t.diagnostic(`SDK: ${sdk.sdkUrl}; Node ${process.version}; local TypeScript loaded through jiti`);

	async function fixture(st, factories, plans, config = {}) {
		const directory = join(sdk.root, `joint-${++fixtureNumber}`);
		const cwd = join(directory, "workspace");
		const agentDir = join(directory, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		saveConfig({
			...DEFAULT_CONFIG, syncSettings: false, maxRetries: 1, baseDelayMs: 1,
			constantDelayMs: 1, stallTimeoutMs: 0, switchAfterErrors: 0, nl: false, ...config,
		});
		writeFileSync(join(agentDir, "stream-tail-guard.config.json"), JSON.stringify({ enabled: true, tailProviders: {} }));
		const runtime = await sdk.runtime(st);
		const manager = sdk.SessionManager.inMemory(cwd);
		const requests = [], wires = [], events = [], toolCalls = [], errors = [], unexpectedFetches = [];
		const arrivals = [];
		let session;
		let agentAborts = 0;
		let authCalls = 0;
		const auth = runtime.getAuth;
		st.mock.method(runtime, "getAuth", function (...args) { authCalls++; return auth.apply(this, args); });
		const nativeStream = runtime.streamSimple;
		const observedStream = function (model, context, options) {
			assert.equal(this, runtime);
			assert.equal(options.onPayload, session.agent.onPayload);
			assert.notEqual(options.signal, session.agent.signal, "shared bridge created a child signal");
			const request = {
				model, messages: structuredClone(context.messages), options,
				parentSignal: session.agent.signal, signal: options.signal,
			};
			requests.push(request);
			// Leave options.fetch intact: this is the guard's wrapped local fetch.
			const stream = nativeStream.call(this, model, context, options);
			void stream.result().then((message) => { request.raw = structuredClone(message); });
			return stream;
		};
		runtime.streamSimple = observedStream;
		st.mock.method(globalThis, "fetch", async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== "https://request-runtime.invalid/v1/chat/completions") {
				unexpectedFetches.push(url);
				throw new Error(`Unexpected synthetic fetch: ${url}`);
			}
			const index = wires.length;
			assert.ok(plans[index], `unexpected provider request ${index + 1}`);
			const request = {
				started: deferred(), cancels: 0, payload: JSON.parse(init.body), signal: init.signal,
			};
			wires.push(request);
			arrivals[index] ??= deferred();
			request.started.promise.then(() => arrivals[index].resolve());
			return new Response(wireBody(plans[index], request), {
				status: 200, headers: { "content-type": "text/event-stream" },
			});
		});
		const settingsManager = sdk.SettingsManager.inMemory({
			packages: [], extensions: [], skills: [], defaultProjectTrust: "never", cacheWarming: "off",
			compaction: { enabled: false },
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } },
		});
		const loader = new sdk.DefaultResourceLoader({
			cwd, agentDir, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			systemPrompt: "Offline regression test. Use record_once only when requested.", appendSystemPrompt: [],
			extensionFactories: factories,
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		assert.equal(loader.getExtensions().extensions.length, 2);
		({ session } = await sdk.createAgentSession({
			cwd, agentDir, modelRuntime: runtime, model: runtime.getModel(PROVIDER, "chat"), thinkingLevel: "off",
			settingsManager, sessionManager: manager, resourceLoader: loader, noTools: true,
			customTools: [{
				name: "record_once", label: "Record once", description: "Records a value in test memory only",
				parameters: Type.Object({ value: Type.String() }),
				async execute(id, args) {
					toolCalls.push({ id, args });
					return { content: [{ type: "text", text: "recorded" }], details: {} };
				},
			}],
		}));
		const identity = session.agent.streamFunction;
		const abort = session.agent.abort;
		st.mock.method(session.agent, "abort", function (...args) { agentAborts++; return abort.apply(this, args); });
		const unsubscribe = session.subscribe((event) => events.push(event));
		st.after(async () => {
			try {
				await bounded(session.abort(), "joint fixture cancellation");
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				unsubscribe();
				session.dispose();
				forgetSession(session);
				for (const wire of wires) wire.close?.();
			}
			assert.equal(runtime.streamSimple, observedStream, "shutdown released both middleware bindings");
			assert.equal(canAbortRequest(manager), false, "shutdown left no active registration");
			assert.deepEqual(errors, [], "no swallowed extension failures");
			assert.deepEqual(unexpectedFetches, []);
		});
		assert.ok(session instanceof sdk.AgentSession);
		assert.equal(resolveSession(manager), session, "factories and constructor share the exact SDK prototype");
		await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
		assert.deepEqual(session.getActiveToolNames(), ["record_once"]);
		assert.equal(session.agent.streamFunction, identity, "binding preserves the auth identity");
		assert.notEqual(runtime.streamSimple, observedStream);
		return {
			session, manager, requests, wires, events, toolCalls,
			agentAborts: () => agentAborts,
			retries: () => events.filter((event) => event.type === "auto_retry_start"),
			records: () => manager.getEntries().filter((entry) => entry.customType === "stream_tail_guard_request").map((entry) => entry.data),
			history: () => manager.getEntries().filter((entry) => entry.type === "message").map((entry) => entry.message),
			async started(index = 0) { arrivals[index] ??= deferred(); await bounded(arrivals[index].promise, "synthetic body consumed"); },
			async prompt() {
				await bounded(session.prompt("Exercise the local regression scenario"), "joint SDK prompt");
				assert.equal(session.agent.streamFunction, identity);
				assert.equal(sdk.AgentSession.prototype.abort, originalSessionAbort);
				assert.equal(authCalls, requests.length, "one auth resolution per request; no streamFunction identity regression");
				assert.equal(wires.length, requests.length, "no hidden provider-level retry");
				assert.equal(canAbortRequest(manager), false);
				assert.deepEqual(errors, []);
			},
		};
	}

	for (const [name, factories] of [["guard then retry", [guard, retry]], ["retry then guard", [retry, guard]]]) {
		await t.test(name, async (order) => {
			const results = [];
			const remember = (probe) => results.push({
				raw: probe.requests.map((request) => request.raw.stopReason),
				history: assistants(probe.history()).map((message) => message.stopReason),
				transport: probe.records().map((record) => record.transport.reason),
				retries: probe.retries().length, tools: probe.toolCalls.length, agentAborts: probe.agentAborts(),
			});

			await order.test("hanging terminal tool response executes exactly once and continues", async (st) => {
				const probe = await fixture(st, factories, [
					{ chunks: [toolDelta(), chat({}, "tool_calls"), usage(), DONE], end: "hang" }, textAnswer(),
				]);
				await probe.prompt();
				assert.deepEqual(probe.requests.map((request) => request.raw.stopReason), ["toolUse", "stop"]);
				assert.deepEqual(probe.toolCalls, [{ id: "call_joint_once", args: { value: "one" } }]);
				assert.equal(probe.history().filter((message) => message.role === "toolResult").length, 1);
				assert.equal(probe.requests[1].messages.filter((message) => message.role === "toolResult").length, 1);
				assert.equal(probe.retries().length, 0);
				assert.equal(probe.agentAborts(), 0);
				assert.deepEqual(probe.wires.map((wire) => wire.cancels), [1, 1]);
				assert.deepEqual(probe.records().map((record) => record.transport.reason), ["terminal", "terminal"]);
				assert.ok(probe.requests.every((request) => !request.parentSignal.aborted && !request.signal.aborted));
				remember(probe);
			});

			for (const end of ["error", "eof"]) {
				await order.test(`${end === "error" ? "socket failure" : "EOF without finish_reason"} never executes a partial tool`, async (st) => {
					const probe = await fixture(st, factories, [
						{ chunks: [toolDelta()], end }, textAnswer(),
					], { errorPatterns: ["without finish_reason"] });
					await probe.prompt();
					assert.equal(probe.requests[0].raw.stopReason, "error");
					assert.match(probe.requests[0].raw.errorMessage, end === "error" ? /ECONNRESET|socket/ : /without finish_reason/);
					assert.equal(probe.requests[0].raw.content.some((part) => part.type === "toolCall"), true);
					assert.deepEqual(probe.toolCalls, [], "parsable tool arguments still need a successful terminal result");
					assert.equal(probe.history().some((message) => message.role === "toolResult"), false);
					assert.equal(probe.records()[0].stopReason, "error", "guard observed the original adapter failure");
					assert.equal(probe.records()[0].transport.reason, end === "error" ? "upstream-error" : "eof");
					assert.equal(probe.retries().length, 1, "kun retries the genuine failure");
					assert.equal(probe.requests.length, 2);
					assert.deepEqual(assistants(probe.history()).map((message) => message.stopReason), ["error", "stop"]);
					assert.equal(probe.requests[1].messages.some((message) => message.role === "assistant" || message.role === "toolResult"), false,
						"native retry omits the failed partial tool from the next provider context");
					assert.equal(probe.agentAborts(), 0);
					remember(probe);
				});
			}

			await order.test("thinking-only terminal stays empty to kun and retries normally", async (st) => {
				const probe = await fixture(st, factories, [
					{ chunks: [chat({ reasoning_content: "internal reasoning only" }), chat({}, "stop"), usage(), DONE], end: "hang" }, textAnswer(),
				]);
				await probe.prompt();
				assert.equal(probe.requests[0].raw.stopReason, "stop", "adapter accepted the real terminal");
				assert.ok(probe.requests[0].raw.content.some((part) => part.type === "thinking"));
				assert.equal(probe.requests[0].raw.content.some((part) => part.type === "text" || part.type === "toolCall"), false);
				const failure = assistants(probe.history())[0];
				assert.equal(failure.stopReason, "error");
				assert.match(failure.errorMessage, /kun-retry-empty-response/);
				assert.equal(probe.records()[0].stopReason, "stop", "guard never rewrites thinking-only output");
				assert.equal(probe.retries().length, 1);
				assert.equal(probe.requests.length, 2);
				assert.equal(probe.toolCalls.length, 0);
				assert.equal(probe.agentAborts(), 0);
				remember(probe);
			});

			await order.test("watchdog aborts child only; a fresh request succeeds without agent.abort", async (st) => {
				const probe = await fixture(st, factories, [
					{ chunks: [chat({ content: "unfinished" })], end: "hang" }, textAnswer(),
				], { stallTimeoutMs: 80 });
				const pending = probe.prompt();
				await probe.started();
				const first = probe.requests[0];
				assert.equal(canSoftAbort(probe.manager), true);
				assert.equal(first.parentSignal, probe.session.agent.signal);
				await pending;
				assert.equal(first.signal.aborted, true);
				assert.equal(first.parentSignal.aborted, false);
				assert.equal(first.raw.stopReason, "aborted");
				assert.match(assistants(probe.history())[0].errorMessage, /stall-watchdog-retry/);
				assert.equal(probe.requests.length, 2);
				assert.notEqual(probe.requests[1].signal, first.signal);
				assert.equal(probe.requests[1].signal.aborted, false);
				assert.equal(probe.requests[1].parentSignal.aborted, false);
				assert.equal(probe.requests[1].raw.stopReason, "stop");
				assert.equal(probe.retries().length, 1);
				assert.equal(probe.agentAborts(), 0);
				assert.equal(probe.events.at(-1).aborted, false);
				assert.equal(probe.records()[0].transport.reason, "cancelled");
				assert.equal(probe.records()[0].cancellationSource, "watchdog");
				remember(probe);
			});

			await order.test("user cancellation takes priority and never retries or runs a partial tool", async (st) => {
				const probe = await fixture(st, factories, [{ chunks: [toolDelta()], end: "hang" }], { stallTimeoutMs: 1_000 });
				const pending = probe.prompt();
				await probe.started();
				assert.equal(canSoftAbort(probe.manager), true);
				await bounded(probe.session.abort(), "explicit user cancellation");
				await pending;
				assert.equal(probe.requests.length, 1);
				assert.equal(probe.requests[0].parentSignal.aborted, true);
				assert.equal(probe.requests[0].signal.aborted, true);
				assert.equal(probe.requests[0].raw.stopReason, "aborted");
				const cancelled = assistants(probe.history()).at(-1);
				assert.equal(cancelled.stopReason, "aborted");
				assert.doesNotMatch(cancelled.errorMessage, /stall-watchdog-retry|kun-retry/);
				assert.equal(probe.retries().length, 0);
				assert.equal(probe.toolCalls.length, 0);
				assert.equal(probe.agentAborts(), 1, "only the explicit user cancel calls agent.abort");
				assert.equal(probe.events.at(-1).aborted, true);
				assert.equal(probe.records()[0].transport.reason, "cancelled");
				assert.equal(probe.records()[0].cancellationSource, "user");
				remember(probe);
			});
			orderResults.push(results);
		});
	}
	assert.equal(orderResults[0].length, 6);
	assert.deepEqual(orderResults[1], orderResults[0], "both load orders have identical transport, retry, tool and cancellation outcomes");
});
