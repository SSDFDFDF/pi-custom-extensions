/** Request settlement must release transports even when adapters leave SSE early. */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadTs } from "./_jiti.mjs";
import { assistant, bounded, CONTEXT, deferred, model, offlineSdk, unitRuntime, unitSession } from "./_runtime.mjs";
import { controlled, sse } from "./_sse.mjs";

const factory = (await loadTs("../index.ts")).default;
const { registerRequestSession, bindRequestMiddleware } = await loadTs(
	fileURLToPath(new URL("../../shared/request-runtime.ts", import.meta.url)),
);
const { canAbortRequest } = await loadTs(
	fileURLToPath(new URL("../../shared/request-control.ts", import.meta.url)),
);

for (const retired of [false, true]) {
	for (const outcome of ["resolve", "reject"]) {
		test(`settlement: ${outcome}, retired=${retired}, cleanup precedes live observers and runs once`, async (t) => {
			const { runtime, calls } = unitRuntime();
			const owner = unitSession(runtime);
			registerRequestSession(owner.session);
			const order = [];
			const seen = [];
			const binding = bindRequestMiddleware(owner.manager, Symbol("settlement"), () => ({
				onSettled() {
					assert.equal(canAbortRequest(owner.manager), false);
					assert.equal(getEventListeners(owner.parent.signal, "abort").length, 0);
					order.push("settled");
				},
				onResult(message) { order.push("result"); seen.push(message); },
				onError(error) { order.push("error"); seen.push(error); },
			}));
			t.after(() => binding.dispose());
			assert.equal(binding.installed, true, binding.reason);
			const stream = runtime.streamSimple(model(), CONTEXT, owner.options());
			if (retired) binding.dispose();
			const value = outcome === "resolve" ? assistant() : new Error("original provider rejection");
			const result = outcome === "resolve" ? stream.result() : assert.rejects(stream.result(), (error) => error === value);
			calls[0][outcome](value);
			if (outcome === "resolve") assert.equal(await bounded(result, "resolved request"), value);
			else await bounded(result, "rejected request");
			await new Promise(setImmediate);
			assert.deepEqual(order, retired ? ["settled"] : ["settled", outcome === "resolve" ? "result" : "error"]);
			assert.deepEqual(seen, retired ? [] : [value]);
			assert.equal(calls[0].options.signal.aborted, false, "settlement does not abort the logic child");
			assert.equal(owner.parent.signal.aborted, false);
		});
	}
}

test("settlement: throwing, rejecting and hanging cleanup cannot suppress another cleanup or the result", async (t) => {
	const { runtime, calls } = unitRuntime();
	const owner = unitSession(runtime);
	registerRequestSession(owner.session);
	const settled = [];
	const results = [];
	for (const behavior of ["throw", "reject", "hang", "ok"]) {
		const binding = bindRequestMiddleware(owner.manager, Symbol(behavior), () => ({
			onSettled() {
				settled.push(behavior);
				if (behavior === "throw") throw new Error("cleanup threw");
				if (behavior === "reject") return Promise.reject(new Error("cleanup rejected"));
				if (behavior === "hang") return new Promise(() => {});
			},
			onResult(message) { results.push(message); },
		}));
		t.after(() => binding.dispose());
		assert.equal(binding.installed, true, binding.reason);
	}
	const stream = runtime.streamSimple(model(), CONTEXT, owner.options());
	const message = assistant();
	calls[0].resolve(message);
	assert.equal(await bounded(stream.result(), "result despite broken cleanup", 1000), message);
	await new Promise(setImmediate);
	assert.deepEqual(settled, ["throw", "reject", "hang", "ok"]);
	assert.deepEqual(results, [message, message, message, message]);
	assert.equal(canAbortRequest(owner.manager), false);
	assert.equal(calls[0].options.signal.aborted, false);
});

function firstEvent(api) {
	switch (api) {
		case "openai-completions": return sse(null, { choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] });
		case "openai-responses": return sse("response.created", { type: "response.created", response: { id: "resp_cleanup" } });
		case "anthropic-messages": return sse("message_start", { type: "message_start", message: {
			id: "msg_cleanup", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 },
		} });
		case "google-generative-ai": return sse(null, { candidates: [{ content: { parts: [{ text: "hello" }] } }] });
		default: throw new Error(`Unexpected API: ${api}`);
	}
}

function successfulEvents(api) {
	if (api === "openai-completions") return firstEvent(api)
		+ sse(null, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n";
	if (api === "openai-responses") return firstEvent(api)
		+ sse("response.output_item.added", { type: "response.output_item.added", output_index: 0,
			item: { id: "msg_cleanup", type: "message", role: "assistant", content: [] } })
		+ sse("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "hello" })
		+ sse("response.completed", { type: "response.completed", response: { status: "completed", output: [] } });
	if (api === "anthropic-messages") return firstEvent(api)
		+ sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
		+ sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } })
		+ sse("content_block_stop", { type: "content_block_stop", index: 0 })
		+ sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })
		+ sse("message_stop", { type: "message_stop" });
	return sse(null, { candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }] });
}

/** Exercise the real extension middleware and real adapters, with only the HTTP source synthetic. */
function fixture(t, adapter, api, { hangingCancel = false } = {}) {
	const handlers = new Map();
	const records = [];
	const calls = [];
	const fetchStarted = deferred();
	const releaseFetch = deferred();
	const cancelStarted = deferred();
	let fetchSignal;
	let fetchCalls = 0;
	const upstream = controlled({ onCancel(reason) {
		cancelStarted.resolve(reason);
		if (hangingCancel) return new Promise(() => {});
	} });
	const runtime = { streamSimple(requestModel, context, options) {
		calls.push(options);
		return adapter.streamSimple(requestModel, context, options);
	} };
	const original = runtime.streamSimple;
	const owner = unitSession(runtime);
	registerRequestSession(owner.session);
	const ctx = { sessionManager: owner.manager, ui: { notify() {} } };
	factory({
		on: (event, handler) => handlers.set(event, handler),
		registerCommand() {},
		appendEntry: (type, data) => records.push({ type, data }),
	});
	handlers.get("session_start")({}, ctx);
	assert.notEqual(runtime.streamSimple, original, "the extension binds the captured session");
	const retire = () => handlers.get("session_shutdown")({}, ctx);
	t.after(() => { releaseFetch.resolve(); owner.parent.abort(); retire(); });
	return {
		owner, upstream, records, calls, cancelStarted,
		get fetchSignal() { return fetchSignal; },
		get fetchCalls() { return fetchCalls; },
		start(hooks = {}) {
			return runtime.streamSimple(model(api), CONTEXT, owner.options({
				apiKey: "synthetic-cleanup-key", maxRetries: 0, reasoning: "off", ...hooks,
				fetch: async (_input, init) => {
					fetchCalls++;
					fetchSignal = init.signal;
					fetchStarted.resolve();
					await releaseFetch.promise;
					return new Response(upstream.stream, { headers: { "content-type": "text/event-stream" } });
				},
			}));
		},
		async release({ retired = false } = {}) {
			await bounded(fetchStarted.promise, "provider reached offline fetch");
			assert.equal(canAbortRequest(owner.manager), true, "request is registered before retirement");
			if (retired) {
				retire(); // The actual extension calls binding.dispose() here, before the request settles.
				assert.equal(runtime.streamSimple, original);
			}
			releaseFetch.resolve();
		},
	};
}

function assertReleased(f, { retired, reason = "cancelled", cancelled = 1 } = {}) {
	assert.equal(f.upstream.cancels, cancelled, "upstream cancellation is exactly once");
	assert.equal(f.upstream.stream.locked, false, "the guard releases its upstream reader");
	assert.equal(getEventListeners(f.fetchSignal, "abort").length, 0, "no transport abort listener remains");
	assert.equal(getEventListeners(f.owner.parent.signal, "abort").length, 0);
	// Some adapters retain their own listener on the logic child even without a guard.
	// The combined fetch signal above is the transport lifetime owned by this middleware.
	assert.equal(f.owner.parent.signal.aborted, false, "cleanup does not cancel the run");
	assert.equal(f.calls[0].signal.aborted, false, "cleanup does not cancel the logic child");
	assert.equal(canAbortRequest(f.owner.manager), false);
	assert.equal(f.fetchCalls, 1, "no provider retry or external request");
	if (retired) assert.deepEqual(f.records, [], "retired observers do not append diagnostics");
	else {
		assert.equal(f.records.length, 1);
		assert.equal(f.records[0].type, "stream_tail_guard_request");
		assert.equal(f.records[0].data.transport?.reason, reason, "transport cleanup precedes result diagnostics");
		assert.equal(f.records[0].data.cancellationSource, reason === "cancelled" ? "adapter" : undefined);
	}
}

test("settlement: real provider adapters release abandoned guarded transports offline", { timeout: 30_000 }, async (t) => {
	const sdk = await offlineSdk(t); // Blocks fetch, HTTP, TCP and TLS; config reads use a temporary agent dir.
	const adapters = {
		"openai-completions": sdk.compat.openAICompletionsApi(),
		"openai-responses": sdk.compat.openAIResponsesApi(),
		"anthropic-messages": sdk.compat.anthropicMessagesApi(),
		"google-generative-ai": sdk.compat.googleGenerativeAIApi(),
	};
	const cases = [
		{ api: "google-generative-ai", trigger: "provider-error" },
		...["openai-completions", "openai-responses", "anthropic-messages"].map((api) => ({ api, trigger: "onResponse" })),
		...Object.keys(adapters).map((api) => ({ api, trigger: "onProviderStreamEvent" })),
	];
	for (const { api, trigger } of cases) for (const retired of [false, true]) for (const hangingCancel of [false, true]) {
		await t.test(`${api} ${trigger}, retired=${retired}, hangingCancel=${hangingCancel}`, async (st) => {
			const f = fixture(st, adapters[api], api, { hangingCancel });
			const sentinel = new Error(`cleanup regression: ${trigger}`);
			let hookCalls = 0;
			const hooks = trigger === "provider-error" ? {} : { [trigger]() { hookCalls++; throw sentinel; } };
			// Neither EOF nor a hard terminal is sent: only settlement can clean the abandoned source.
			if (trigger === "provider-error") f.upstream.push(sse(null, {
				error: { code: 503, message: "offline cleanup unavailable", status: "UNAVAILABLE" },
			}));
			else if (trigger === "onProviderStreamEvent") f.upstream.push(firstEvent(api));
			const stream = f.start(hooks);
			await f.release({ retired });
			const message = await bounded(stream.result(), "adapter result despite abandoned/hanging transport", 1500);
			await new Promise(setImmediate);
			assert.equal(message.stopReason, "error", "transport cleanup cannot turn provider errors into aborts");
			assert.match(message.errorMessage, trigger === "provider-error" ? /offline cleanup unavailable/ : /cleanup regression:/);
			assert.equal(hookCalls, trigger === "provider-error" ? 0 : 1);
			assertReleased(f, { retired });
			assert.equal(f.fetchSignal.aborted, true, "the independent transport is cancelled after settlement");
			if (!retired) assert.equal(f.records[0].data.stopReason, "error");
			await bounded(f.cancelStarted.promise, "cancel was dispatched without awaiting its result", 500);
			f.owner.parent.abort();
			assert.equal(f.upstream.cancels, 1, "later user cancellation cannot repeat cleanup");
		});
	}
	for (const [api, adapter] of Object.entries(adapters)) {
		await t.test(`${api}: cleanup preserves a successful result and its terminal/EOF outcome`, async (st) => {
			const f = fixture(st, adapter, api);
			f.upstream.push(successfulEvents(api));
			const naturalEof = api === "google-generative-ai";
			if (naturalEof) f.upstream.close();
			const stream = f.start();
			await f.release();
			const message = await bounded(stream.result(), "successful adapter result");
			await new Promise(setImmediate);
			assert.equal(message.stopReason, "stop", message.errorMessage);
			assert.equal(message.errorMessage, undefined);
			assert.equal(message.content.find((block) => block.type === "text")?.text, "hello");
			assertReleased(f, { reason: naturalEof ? "eof" : "terminal", cancelled: naturalEof ? 0 : 1 });
			assert.equal(f.records[0].data.stopReason, "stop");
		});
	}
});
