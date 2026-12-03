/** Session request wiring against the real Pi 1.7 compat adapters; no provider overrides. */
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { loadTs } from "./_jiti.mjs";
import { controlled, delay, source, sse, within } from "./_sse.mjs";

// The ambient node_modules may contain an older SDK than the running Pi host.
const hostCompat = join(homedir(), ".local/lib/node_modules/@agegr/pi-web/node_modules/@earendil-works/pi-ai/dist/compat.js");
const compat = await import(existsSync(hostCompat) ? pathToFileURL(hostCompat).href : "@earendil-works/pi-ai/compat");
const adapters = {
	"openai-completions": compat.openAICompletionsApi(),
	"openai-responses": compat.openAIResponsesApi(),
	"anthropic-messages": compat.anthropicMessagesApi(),
	"google-generative-ai": compat.googleGenerativeAIApi(),
};
const factory = (await loadTs("../index.ts")).default;
const { registerRequestSession } = await loadTs("../../shared/request-runtime.ts");
const { createGuardedFetch } = await loadTs("../fetch-guard.ts");

const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
const modelFor = (api, extra = {}) => ({
	id: "guard-test-model", name: "guard-test-model", api, provider: "guard-test",
	baseUrl: "https://guard.invalid/v1", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
	...extra,
});
const optionsFor = (signal) => ({ apiKey: "synthetic-test-key", reasoning: "off", maxRetries: 0, signal });
const response = (body) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const chat = (delta, finish_reason = null, extra = {}) => sse(null, { choices: [{ index: 0, delta, finish_reason, ...extra }] });
const chatUsage = () => sse(null, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
const gemini = (text, finishReason) => sse(null, {
	candidates: [{ index: 0, content: { role: "model", parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }],
});
const geminiUsage = () => sse(null, { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } });
function responses(status = "completed", extra = {}) {
	return [
		sse("response.created", { type: "response.created", response: { id: "resp_guard" } }),
		sse("response.output_item.added", { type: "response.output_item.added", output_index: 0,
			item: { id: "msg_guard", type: "message", role: "assistant", content: [] } }),
		sse("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, item_id: "msg_guard", delta: "hello" }),
		sse(`response.${status}`, { type: `response.${status}`, response: { id: "resp_guard", status, output: [],
			usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }, ...extra } }),
	];
}
function anthropic() {
	return [
		sse("message_start", { type: "message_start", message: { id: "msg_guard", type: "message", role: "assistant",
			model: "guard-test-model", content: [], usage: { input_tokens: 10, output_tokens: 0 } } }),
		sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }),
		sse("content_block_stop", { type: "content_block_stop", index: 0 }),
		sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
		sse("message_stop", { type: "message_stop" }),
	];
}
const protocols = [
	{ api: "openai-completions", chunks: () => [chat({ content: "hello" }), chat({}, "stop"), chatUsage(), "data: [DONE]\n\n"], raw: "stop", reason: "terminal" },
	{ api: "openai-responses", chunks: responses, raw: "completed", reason: "terminal" },
	{ api: "anthropic-messages", chunks: anthropic, raw: "end_turn", reason: "terminal" },
	{ api: "google-generative-ai", chunks: () => [gemini("hello"), gemini("", "STOP"), geminiUsage()], raw: "STOP", reason: "tail-idle",
		config: { tailProviders: { "guard-test": { idleMs: 30, maxMs: 200 } } } },
];

// These tests run serially. Only factory/command config I/O sees the temporary env.
async function inAgentDir(directory, run) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = directory;
	try { return await run(); }
	finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
}
async function fixture(t, { config = {}, onPayload = () => {} } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "stream-tail-wiring-"));
	const configFile = join(directory, "stream-tail-guard.config.json");
	writeFileSync(configFile, JSON.stringify(config));
	const handlers = new Map(), commands = new Map();
	const records = [], notices = [], calls = [];
	const runController = new AbortController();
	const manager = {};
	const runtime = {
		streamSimple(model, transcript, options) {
			calls.push({ model, transcript, options });
			return adapters[model.api].streamSimple(model, transcript, options);
		},
	};
	const originalStream = runtime.streamSimple;
	const session = { sessionManager: manager, modelRuntime: runtime, agent: { signal: runController.signal, onPayload } };
	const ctx = { sessionManager: manager, ui: { notify: (text, level) => notices.push({ text, level }) } };
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		registerCommand: (name, command) => commands.set(name, command),
		appendEntry: (type, data) => records.push({ type, data }),
		registerProvider() { assert.fail("session middleware must never register providers"); },
		unregisterProvider() { assert.fail("session middleware must never unregister providers"); },
	};
	t.after(async () => {
		runController.abort();
		await handlers.get("session_shutdown")?.({}, ctx);
		rmSync(directory, { recursive: true, force: true });
	});
	await inAgentDir(directory, () => factory(pi));
	assert.equal(runtime.streamSimple, originalStream, "factory waits for session_start before binding");
	registerRequestSession(session);
	await handlers.get("session_start")({}, ctx);
	assert.notEqual(runtime.streamSimple, originalStream, "captured session is bound at session_start");
	return {
		session, runtime, originalStream, runController, handlers, ctx, records, notices, calls,
		writeConfig: (value) => writeFileSync(configFile, JSON.stringify(value)),
		command: (args) => inAgentDir(directory, () => commands.get("stream-guard").handler(args, ctx)),
		start(api, fetch, { model = modelFor(api), transcript = context, ...options } = {}) {
			return runtime.streamSimple(model, transcript, { ...optionsFor(runController.signal), onPayload, fetch, ...options });
		},
	};
}
function comparable(message) {
	const copy = structuredClone(message);
	// Wall-clock metadata differs between independent requests; retain every semantic field.
	delete copy.timestamp;
	delete copy.durationMs;
	return copy;
}
async function direct(api, chunks, { model = modelFor(api), ...options } = {}) {
	return within(adapters[api].streamSimple(model, context, {
		...optionsFor(new AbortController().signal), fetch: async () => response(source(chunks, { hang: false })), ...options,
	}).result(), 5000);
}
function lastRecord(f) {
	assert.ok(f.records.length, "request completion must append metadata");
	const entry = f.records.at(-1);
	assert.equal(entry.type, "stream_tail_guard_request");
	return entry.data;
}
async function nextEvent(stream, predicate) {
	for await (const event of stream) if (predicate(event)) return event;
	assert.fail("stream ended before the expected event");
}

for (const protocol of protocols) {
	test(`${protocol.api}: hanging terminal completes through the session runtime`, { timeout: 10_000 }, async (t) => {
		const f = await fixture(t, { config: protocol.config });
		let cancels = 0;
		const message = await within(f.start(protocol.api, async () => response(source(protocol.chunks(), { onCancel() { cancels++; } }))).result(), 5000);
		assert.equal(message.stopReason, "stop");
		assert.equal(message.rawStopReason, protocol.raw);
		assert.equal(message.errorMessage, undefined);
		assert.equal(message.content.find((part) => part.type === "text")?.text, "hello");
		assert.equal(message.usage.totalTokens, 12);
		assert.equal(cancels, 1);
		assert.equal(lastRecord(f).transport.reason, protocol.reason);
		assert.equal(lastRecord(f).httpAttempts, 1);
		assert.equal(f.runController.signal.aborted, false, "tail closure does not abort the parent run");
	});

	test(`${protocol.api}: normal EOF has the same adapter result with and without the guard`, { timeout: 10_000 }, async (t) => {
		const f = await fixture(t);
		const baseline = await direct(protocol.api, protocol.chunks());
		const guarded = await within(f.start(protocol.api, async () => response(source(protocol.chunks(), { hang: false }))).result(), 5000);
		assert.equal(baseline.stopReason, "stop");
		assert.deepEqual(comparable(guarded), comparable(baseline));
	});
}

test("session_start installs only request middleware; commands and shutdown never change providers", async (t) => {
	const before = process.env.PI_CODING_AGENT_DIR;
	const f = await fixture(t);
	assert.equal(process.env.PI_CODING_AGENT_DIR, before);
	assert.deepEqual([...f.handlers.keys()].sort(), ["session_shutdown", "session_start"]);
	await f.command("status");
	assert.match(f.notices.at(-1).text, /stream-tail-guard: on.*request middleware=bound/);
	await f.command("off");
	const fetch = async () => response(source([chat({ content: "off" }), chat({}, "stop")], { hang: false }));
	assert.equal((await within(f.start("openai-completions", fetch).result())).stopReason, "stop");
	assert.equal(f.calls.at(-1).options.fetch, fetch, "off passes through the custom fetch");
	assert.equal(f.records.length, 0);
	f.writeConfig({ enabled: true });
	await f.command("reload");
	assert.equal((await within(f.start("openai-completions", fetch).result())).stopReason, "stop");
	assert.notEqual(f.calls.at(-1).options.fetch, fetch);
	assert.equal(lastRecord(f).transport.reason, "eof");
	await f.handlers.get("session_shutdown")({}, f.ctx);
	assert.equal(f.runtime.streamSimple, f.originalStream);
	assert.equal(process.env.PI_CODING_AGENT_DIR, before);
});

test("Chat without DONE waits for natural EOF by default and keeps finish_reason", async (t) => {
	const f = await fixture(t);
	const body = controlled();
	const stream = f.start("openai-completions", async () => response(body.stream));
	let settled = false;
	const result = stream.result().then((message) => { settled = true; return message; });
	body.push(chat({ content: "hello" }));
	await within(nextEvent(stream, (event) => event.type === "text_delta"));
	body.push(chat({}, "stop"));
	await delay(80);
	assert.equal(settled, false);
	assert.equal(body.cancels, 0);
	body.close();
	const message = await within(result);
	assert.equal(message.stopReason, "stop");
	assert.equal(message.rawStopReason, "stop");
	assert.equal(lastRecord(f).transport.reason, "eof");
});

test("Chat EOF without finish_reason remains an adapter error", async (t) => {
	const f = await fixture(t);
	const chunks = [chat({ content: "unfinished" })];
	const baseline = await direct("openai-completions", chunks);
	const message = await within(f.start("openai-completions", async () => response(source(chunks, { hang: false }))).result());
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage, /without finish_reason/);
	assert.deepEqual(comparable(message), comparable(baseline));
	assert.equal(lastRecord(f).transport.reason, "eof");
});

test("Chat empty finish_reason cannot start a tail timer before delayed content and a real finish", async (t) => {
	const f = await fixture(t, { config: { tailProviders: { "guard-test": { idleMs: 20, maxMs: 100 } } } });
	const body = controlled();
	const stream = f.start("openai-completions", async () => response(body.stream));
	let settled = false;
	const result = stream.result().then((message) => { settled = true; return message; });
	body.push(chat({ content: "hello" }, ""));
	await within(nextEvent(stream, (event) => event.type === "text_delta"));
	await delay(80);
	assert.equal(settled, false);
	assert.equal(body.cancels, 0);
	body.push(chat({ content: " later" }));
	body.push(chat({}, "stop"));
	const message = await within(result);
	assert.equal(message.stopReason, "stop");
	assert.equal(message.content[0].text, "hello later");
	assert.equal(lastRecord(f).transport.reason, "tail-idle");
});

for (const api of ["openai-completions", "google-generative-ai"]) {
	test(`${api}: usage before finish never closes the stream`, async (t) => {
		const f = await fixture(t, { config: { tailProviders: { "guard-test": { idleMs: 20, maxMs: 100 } } } });
		const body = controlled();
		const stream = f.start(api, async () => response(body.stream));
		let settled = false;
		const result = stream.result().then((message) => { settled = true; return message; });
		body.push(api === "openai-completions" ? chatUsage() : geminiUsage());
		await within(nextEvent(stream, (event) => event.type === "start"));
		await delay(80);
		assert.equal(settled, false, "usage alone cannot start the opt-in tail timer");
		assert.equal(body.cancels, 0);
		body.push(api === "openai-completions" ? chat({ content: "hello" }) : gemini("hello"));
		await within(nextEvent(stream, (event) => event.type === "text_delta"));
		body.push(api === "openai-completions" ? chat({}, "stop") : gemini("", "STOP"));
		const message = await within(result);
		assert.equal(message.stopReason, "stop");
		assert.equal(message.usage.totalTokens, 12);
		assert.equal(lastRecord(f).transport.reason, "tail-idle");
	});
}

test("Anthropic EOF without message_stop remains an adapter error", async (t) => {
	const f = await fixture(t);
	const chunks = anthropic().slice(0, -1);
	const baseline = await direct("anthropic-messages", chunks);
	const message = await within(f.start("anthropic-messages", async () => response(source(chunks, { hang: false }))).result());
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage, /before message_stop/);
	assert.deepEqual(comparable(message), comparable(baseline));
});

const stopCases = [
	{ name: "Responses incomplete max_output_tokens", api: "openai-responses", chunks: () => responses("incomplete", { incomplete_details: { reason: "max_output_tokens" } }), stop: "length", raw: "incomplete.max_output_tokens" },
	{ name: "Responses incomplete content_filter", api: "openai-responses", chunks: () => responses("incomplete", { incomplete_details: { reason: "content_filter" } }), stop: "error", raw: "incomplete.content_filter" },
	{ name: "Responses failed", api: "openai-responses", chunks: () => responses("failed", { error: { code: "server_error", message: "upstream rejected" } }), stop: "error", raw: "failed" },
	{ name: "OpenRouter length.max_tokens", api: "openai-completions", provider: "openrouter", chunks: () => [chat({ content: "hello" }), chat({}, "length", { native_finish_reason: "max_tokens" })], stop: "length", raw: "length.max_tokens" },
	{ name: "Chat network_error", api: "openai-completions", chunks: () => [chat({ content: "hello" }), chat({}, "network_error")], stop: "error", raw: "network_error" },
	{ name: "Chat content_filter", api: "openai-completions", chunks: () => [chat({ content: "hello" }), chat({}, "content_filter")], stop: "error", raw: "content_filter" },
	{ name: "Gemini CONTINUATION", api: "google-generative-ai", chunks: () => [gemini("hello", "CONTINUATION")], stop: "length", raw: "CONTINUATION" },
	{ name: "Gemini MAX_TOKENS", api: "google-generative-ai", chunks: () => [gemini("hello", "MAX_TOKENS")], stop: "length", raw: "MAX_TOKENS" },
	{ name: "Gemini SAFETY", api: "google-generative-ai", chunks: () => [gemini("hello", "SAFETY")], stop: "error", raw: "SAFETY" },
	{ name: "Gemini unknown network_error", api: "google-generative-ai", chunks: () => [gemini("hello", "network_error")], stop: "error", raw: "network_error" },
];
for (const item of stopCases) {
	test(`${item.name}: transport closure preserves the adapter's status`, async (t) => {
		const provider = item.provider ?? "guard-test";
		const f = await fixture(t, { config: { tailProviders: { [provider]: { idleMs: 20, maxMs: 100 } } } });
		const model = modelFor(item.api, { provider });
		const baseline = await direct(item.api, item.chunks(), { model });
		const message = await within(f.start(item.api, async () => response(source(item.chunks())), { model }).result());
		assert.equal(message.stopReason, item.stop);
		assert.equal(message.rawStopReason, item.raw);
		assert.deepEqual(comparable(message), comparable(baseline));
	});
}

for (const protocol of protocols) {
	test(`${protocol.api}: parent cancellation is never recovered into success`, async (t) => {
		const f = await fixture(t, { config: { tailProviders: { "guard-test": { idleMs: 1000, maxMs: 2000 } } } });
		const body = controlled();
		const stream = f.start(protocol.api, async () => response(body.stream));
		// Keep the hard terminal pending. A Chat/Gemini finish alone cannot defeat cancel.
		const chunks = protocol.chunks();
		if (protocol.api === "google-generative-ai") for (const chunk of chunks) body.push(chunk);
		else for (const chunk of chunks.slice(0, -1)) body.push(chunk);
		await within(nextEvent(stream, (event) => event.type === "text_delta"));
		f.runController.abort(new DOMException("user cancelled", "AbortError"));
		const message = await within(stream.result());
		assert.equal(message.stopReason, "aborted");
		assert.ok(message.errorMessage);
		assert.equal(lastRecord(f).transport.reason, "cancelled");
		assert.equal(body.cancels, 1);
		assert.equal(f.calls.at(-1).options.signal.aborted, true);
	});
}

for (const protocol of protocols) {
	test(`${protocol.api}: custom fetch, onPayload and headers survive request wrapping`, async (t) => {
		const headers = { "x-custom-header": "kept", "x-payload-header": "before" };
		let payloadCalls = 0, fetchCalls = 0;
		const onPayload = (payload, model) => {
			payloadCalls++;
			assert.equal(model.api, protocol.api);
			headers["x-payload-header"] = "after";
			return protocol.api === "google-generative-ai"
				? { ...payload, config: { ...payload.config, temperature: 0.125 } }
				: { ...payload, temperature: 0.125 };
		};
		const f = await fixture(t, { onPayload });
		const customFetch = async (input, init) => {
			fetchCalls++;
			const request = new Request(input, init);
			assert.equal(request.headers.get("x-custom-header"), "kept");
			const payload = JSON.parse(await request.text());
			assert.equal(protocol.api === "google-generative-ai" ? payload.generationConfig?.temperature : payload.temperature, 0.125);
			return response(source(protocol.chunks(), { hang: false }));
		};
		const message = await within(f.start(protocol.api, customFetch, { headers }).result());
		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.equal(payloadCalls, 1);
		assert.equal(fetchCalls, 1);
		const passed = f.calls.at(-1).options;
		assert.equal(passed.onPayload, onPayload);
		assert.equal(passed.headers, headers);
		assert.equal(headers["x-payload-header"], "after");
		assert.notEqual(passed.fetch, customFetch);
		assert.notEqual(passed.signal, f.runController.signal, "shared bridge supplies a request child signal");
		assert.equal(passed.signal.aborted, false);
		assert.equal(f.runController.signal.aborted, false);
	});
}

test("unowned runtime requests and direct provider calls keep their original options", async (t) => {
	const f = await fixture(t);
	const api = "openai-completions", model = modelFor(api);
	const fetch = async () => response(source([chat({ content: "hello" }), chat({}, "stop")], { hang: false }));
	const externalSignal = new AbortController().signal;
	for (const options of [
		{ ...optionsFor(externalSignal), onPayload: f.session.agent.onPayload, fetch },
		{ ...optionsFor(f.runController.signal), onPayload: () => {}, fetch },
		{ ...optionsFor(f.runController.signal), fetch },
	]) {
		assert.equal((await within(f.runtime.streamSimple(model, context, options).result())).stopReason, "stop");
		assert.equal(f.calls.at(-1).options, options);
	}
	const directOptions = { ...optionsFor(f.runController.signal), onPayload: f.session.agent.onPayload, fetch };
	assert.equal((await within(adapters[api].streamSimple(model, context, directOptions).result())).stopReason, "stop");
	assert.equal(f.records.length, 0);
});

test("direct createGuardedFetch passes the caller's signal to the real provider request", async () => {
	const parent = new AbortController();
	const outcomes = [];
	const options = {
		...optionsFor(parent.signal),
		fetch: createGuardedFetch(async (input, init) => {
			assert.ok(init?.signal ?? (input instanceof Request && input.signal));
			return response(source([chat({ content: "hello" }), chat({}, "stop"), "data: [DONE]\n\n"]));
		}, { api: "openai-completions", onEnd: (outcome) => outcomes.push(outcome) }),
	};
	const message = await within(adapters["openai-completions"].streamSimple(modelFor("openai-completions"), context, options).result());
	assert.equal(message.stopReason, "stop");
	assert.equal(options.signal, parent.signal);
	assert.equal(parent.signal.aborted, false);
	assert.equal(outcomes[0].reason, "terminal");
});

test("reload and off apply to new requests while an active tail keeps its config snapshot", async (t) => {
	const f = await fixture(t, { config: { notify: true, tailProviders: { "guard-test": { idleMs: 40, maxMs: 200 } } } });
	const body = controlled();
	const stream = f.start("openai-completions", async () => response(body.stream));
	body.push(chat({ content: "hello" }));
	await within(nextEvent(stream, (event) => event.type === "text_delta"));
	f.writeConfig({ enabled: true, notify: false, tailProviders: {} });
	await f.command("reload");
	await f.command("off");
	body.push(chat({}, "stop"));
	assert.equal((await within(stream.result())).stopReason, "stop");
	assert.equal(lastRecord(f).transport.reason, "tail-idle");
	assert.ok(f.notices.some(({ text }) => /tail-idle, result=stop/.test(text)), "in-flight notify snapshot survives reload");
	const fetch = async () => response(source([chat({ content: "next" }), chat({}, "stop")], { hang: false }));
	assert.equal((await within(f.start("openai-completions", fetch).result())).stopReason, "stop");
	assert.equal(f.calls.at(-1).options.fetch, fetch);
	assert.equal(f.records.length, 1);
});

test("diagnostics contain request metadata without prompts, tool arguments, credentials or error bodies", async (t) => {
	const f = await fixture(t, { config: { notify: true } });
	const secrets = ["PROMPT_PRIVATE_SENTINEL", "TOOL_PRIVATE_SENTINEL", "ERROR_PRIVATE_SENTINEL", "KEY_PRIVATE_SENTINEL"];
	const chunks = [
		chat({ tool_calls: [{ index: 0, id: "call_private", type: "function", function: { name: "probe", arguments: JSON.stringify({ command: secrets[1] }) } }] }),
		chat({}, "tool_calls"),
	];
	let index = 0;
	const body = new ReadableStream({ pull(controller) {
		if (index < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[index++]));
		else controller.error(new Error(`terminated: ${secrets[2]}`));
	} }, { highWaterMark: 0 });
	const message = await within(f.start("openai-completions", async () => response(body), {
		apiKey: secrets[3], transcript: { messages: [{ role: "user", content: secrets[0], timestamp: 0 }] },
	}).result());
	assert.equal(message.stopReason, "error");
	assert.ok(message.content.some((part) => part.type === "toolCall"));
	assert.match(message.errorMessage, /ERROR_PRIVATE_SENTINEL/);
	const record = lastRecord(f);
	assert.equal(record.transport.reason, "upstream-error");
	assert.equal(record.stopReason, "error");
	assert.deepEqual(Object.keys(record).sort(), ["api", "at", "durationMs", "httpAttempts", "id", "lastHttpStatus", "model", "provider", "rawStopReason", "stopReason", "transport"]);
	assert.equal(record.httpAttempts, 1);
	assert.equal(record.lastHttpStatus, 200);
	assert.ok(record.transport.bytes > 0);
	await f.command("trace");
	await f.command("status");
	const diagnostics = JSON.stringify({ records: f.records, notices: f.notices });
	for (const secret of secrets) assert.equal(diagnostics.includes(secret), false, secret);
	assert.equal(diagnostics.includes("call_private"), false);
});

test("ordinary HTTP gzip SSE keeps the same adapter result through the guard", { timeout: 10_000 }, async (t) => {
	const payload = gzipSync(Buffer.from(responses().join("")));
	const server = http.createServer((_request, res) => {
		res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip", "content-length": payload.length });
		res.end(payload);
	});
	t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const model = modelFor("openai-responses", { baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
	const f = await fixture(t);
	const baseline = await direct("openai-responses", [], { model, fetch: globalThis.fetch });
	const guarded = await within(f.start("openai-responses", globalThis.fetch, { model }).result(), 5000);
	assert.equal(guarded.stopReason, "stop", guarded.errorMessage);
	assert.deepEqual(comparable(guarded), comparable(baseline));
	assert.equal(lastRecord(f).transport.reason, "terminal");
});
