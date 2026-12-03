/** Real adapters + real AgentLoop: transport closure must never authorize unsafe tools. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { loadTs } from "./_jiti.mjs";
import { source, sse, within } from "./_sse.mjs";

const hostRoot = join(homedir(), ".local/lib/node_modules/@agegr/pi-web/node_modules/@earendil-works");
const fromHost = (name, file, fallback) => {
	const path = join(hostRoot, name, "dist", file);
	return import(existsSync(path) ? pathToFileURL(path).href : fallback);
};
const [compat, { runAgentLoop }] = await Promise.all([
	fromHost("pi-ai", "compat.js", "@earendil-works/pi-ai/compat"),
	fromHost("pi-agent-core", "agent-loop.js", "@earendil-works/pi-agent-core"),
]);
const { createGuardedFetch } = await loadTs("../fetch-guard.ts");
const adapters = {
	"openai-completions": compat.openAICompletionsApi(),
	"openai-responses": compat.openAIResponsesApi(),
	"anthropic-messages": compat.anthropicMessagesApi(),
	"google-generative-ai": compat.googleGenerativeAIApi(),
};
const completeArguments = '{"command":"count once"}';
const partialArguments = '{"command":"must never execute';
const modelFor = (api, provider = "guard-test") => ({
	id: "guard-tool-model", name: "guard-tool-model", provider, api, baseUrl: "https://guard.invalid/v1",
	reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const chatFinish = (finish_reason, extra = {}) => sse(null, { choices: [{ index: 0, delta: {}, finish_reason, ...extra }] });
function chatTool(args, { finish = "tool_calls", native, terminal = true } = {}) {
	return [
		sse(null, { choices: [{ index: 0, finish_reason: null, delta: { tool_calls: [{ index: 0, id: "call_probe", type: "function", function: { name: "probe", arguments: args } }] } }] }),
		...(finish === null ? [] : [chatFinish(finish, native ? { native_finish_reason: native } : {})]),
		...(terminal ? ["data: [DONE]\n\n"] : []),
	];
}
function responsesTool(args, { finalize = true, terminal = true, status = "completed" } = {}) {
	const item = { type: "function_call", id: "fc_probe", call_id: "call_probe", name: "probe", arguments: args };
	return [
		sse("response.created", { type: "response.created", response: { id: "resp_probe" } }),
		sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } }),
		sse("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_probe", delta: args }),
		...(finalize ? [
			sse("response.function_call_arguments.done", { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_probe", arguments: args }),
			sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item }),
		] : []),
		...(terminal ? [sse(`response.${status}`, { type: `response.${status}`, response: {
			id: "resp_probe", status, output: finalize ? [item] : [],
			...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
			...(status === "failed" ? { error: { code: "server_error", message: "upstream failed" } } : {}),
			usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
		} })] : []),
	];
}
function anthropicTool(args, { finalize = true, terminal = true } = {}) {
	return [
		sse("message_start", { type: "message_start", message: { id: "msg_probe", type: "message", role: "assistant", model: "guard-tool-model", content: [], usage: { input_tokens: 10, output_tokens: 0 } } }),
		sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_probe", name: "probe", input: {} } }),
		sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } }),
		...(finalize ? [sse("content_block_stop", { type: "content_block_stop", index: 0 })] : []),
		sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } }),
		...(terminal ? [sse("message_stop", { type: "message_stop" })] : []),
	];
}
function geminiTool(args, { finish = "STOP" } = {}) {
	return [sse(null, {
		candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: { id: "call_probe", name: "probe", args: JSON.parse(args) } }] }, finishReason: finish }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
	})];
}
const protocols = [
	{ api: "openai-completions", chunks: chatTool, reason: "terminal" },
	{ api: "openai-responses", chunks: responsesTool, reason: "terminal" },
	{ api: "anthropic-messages", chunks: anthropicTool, reason: "terminal" },
	{ api: "google-generative-ai", chunks: geminiTool, reason: "tail-idle", tailIdleMs: 25 },
];

async function execute(api, chunks, {
	guarded = true, hang = false, socketError = false, cancel = false, tailIdleMs = 0, provider,
} = {}) {
	const controller = new AbortController();
	const outcomes = [], toolResults = [], argumentsSeen = [], assistantMessages = [];
	let executions = 0, requests = 0, cancels = 0;
	const body = socketError ? (() => {
		let index = 0;
		return new ReadableStream({
			pull(stream) {
				if (index < chunks.length) stream.enqueue(new TextEncoder().encode(chunks[index++]));
				else stream.error(new Error("terminated: other side closed (UND_ERR_SOCKET)"));
			},
		}, { highWaterMark: 0 });
	})() : source(chunks, { hang, onCancel() { cancels++; } });
	const base = async () => {
		requests++;
		assert.equal(requests, 1, "one real provider request per agent turn");
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	};
	const fetch = guarded ? createGuardedFetch(base, {
		api, tailIdleMs, tailMaxMs: 2000, onEnd: (outcome) => outcomes.push(outcome),
	}) : base;
	const model = modelFor(api, provider);
	const tool = {
		name: "probe", label: "probe", description: "Increment an in-memory counter only",
		parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
		execute: async (_id, args) => {
			executions++;
			argumentsSeen.push(args);
			return { content: [{ type: "text", text: "counted" }] };
		},
	};
	const onPayload = () => {};
	try {
		await within(runAgentLoop(
			[{ role: "user", content: "Use the in-memory probe", timestamp: 0 }],
			{ messages: [], tools: [tool] },
			{ model, apiKey: "synthetic-test-key", maxRetries: 0, reasoning: "off", fetch, onPayload,
				convertToLlm: (messages) => messages, finishTurn: () => ({ action: "end" }) },
			async (event) => {
				if (cancel && event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta") {
					controller.abort(new DOMException("User cancelled", "AbortError"));
				}
				if (event.type === "message_end" && event.message.role === "assistant") assistantMessages.push(event.message);
				if (event.type === "message_end" && event.message.role === "toolResult") toolResults.push(event.message);
			},
			controller.signal,
			(requestModel, transcript, options) => {
				assert.equal(options.signal, controller.signal, "direct adapter requests retain their parent signal");
				assert.equal(options.onPayload, onPayload);
				return adapters[api].streamSimple(requestModel, transcript, options);
			},
		), 5000);
		assert.equal(assistantMessages.length, 1);
		assert.equal(requests, 1);
		return { message: assistantMessages[0], executions, argumentsSeen, toolResults, outcomes, cancels, aborted: controller.signal.aborted };
	} finally { controller.abort(); }
}
function toolCall(result) {
	const calls = result.message.content.filter((part) => part.type === "toolCall");
	assert.equal(calls.length, 1, "the adapter must have received the streamed tool call");
	return calls[0];
}
function assertRejectedArguments(result) {
	assert.equal(result.message.stopReason, "toolUse", result.message.errorMessage);
	assert.ok(toolCall(result).argumentsError, "the real adapter must flag incomplete JSON on finalization");
	assert.equal(result.executions, 0);
	assert.equal(result.toolResults.length, 1, "AgentLoop must run its tool argument validator");
	assert.equal(result.toolResults[0].isError, true);
}

for (const guarded of [false, true]) {
	for (const finish of ["tool_calls", null]) {
		test(`Chat partial JSON at normal EOF: zero executions (guard=${guarded}, finish=${finish})`, async () => {
			const result = await execute("openai-completions", chatTool(partialArguments, { terminal: false, finish }), { guarded });
			if (finish) assertRejectedArguments(result);
			else {
				assert.equal(result.message.stopReason, "error");
				assert.match(result.message.errorMessage, /without finish_reason/);
				assert.ok(toolCall(result).argumentsError);
				assert.equal(result.executions, 0);
				assert.equal(result.toolResults.length, 0);
			}
			if (guarded) assert.equal(result.outcomes[0].reason, "eof");
		});
	}
}

for (const protocol of protocols.filter(({ api }) => api !== "google-generative-ai")) {
	test(`${protocol.api}: partial JSON finalized before a hanging terminal remains argumentsError`, async () => {
		const result = await execute(protocol.api, protocol.chunks(partialArguments), { hang: true });
		assertRejectedArguments(result);
		assert.equal(result.outcomes[0].reason, "terminal");
		assert.equal(result.cancels, 1);
		assert.equal(result.aborted, false);
	});
}

test("Responses terminal without output_item.done remains an error and executes zero tools", async () => {
	const result = await execute("openai-responses", responsesTool(completeArguments, { finalize: false }), { hang: true });
	assert.equal(result.message.stopReason, "error");
	assert.match(result.message.errorMessage, /unfinished tool call/);
	toolCall(result);
	assert.equal(result.executions, 0);
	assert.equal(result.outcomes[0].reason, "terminal");
});

for (const protocol of protocols) {
	test(`${protocol.api}: complete tool with a hanging terminal passes validation and executes exactly once`, async () => {
		const result = await execute(protocol.api, protocol.chunks(completeArguments), { hang: true, tailIdleMs: protocol.tailIdleMs });
		assert.equal(result.message.stopReason, "toolUse", result.message.errorMessage);
		assert.equal(toolCall(result).argumentsError, undefined);
		assert.equal(result.executions, 1);
		assert.deepEqual(result.argumentsSeen, [{ command: "count once" }]);
		assert.equal(result.toolResults.length, 1);
		assert.notEqual(result.toolResults[0].isError, true);
		assert.equal(result.outcomes[0].reason, protocol.reason);
		assert.equal(result.cancels, 1);
		assert.equal(result.aborted, false);
	});

	test(`${protocol.api}: complete JSON with invalid tool schema still executes zero tools`, async () => {
		const result = await execute(protocol.api, protocol.chunks('{"unexpected":"missing command"}'), { hang: true, tailIdleMs: protocol.tailIdleMs });
		assert.equal(result.message.stopReason, "toolUse", result.message.errorMessage);
		assert.equal(toolCall(result).argumentsError, undefined, "JSON is complete; schema validation must reject it");
		assert.equal(result.executions, 0);
		assert.equal(result.toolResults.length, 1);
		assert.equal(result.toolResults[0].isError, true);
	});

	test(`${protocol.api}: socket error after a complete tool never becomes success`, async () => {
		const result = await execute(protocol.api, protocol.chunks(completeArguments, { terminal: false }), { socketError: true });
		assert.equal(result.message.stopReason, "error");
		assert.match(result.message.errorMessage, /UND_ERR_SOCKET|terminated|other side closed/);
		toolCall(result);
		assert.equal(result.executions, 0);
		assert.equal(result.toolResults.length, 0);
		assert.equal(result.outcomes[0].reason, "upstream-error");
	});

	test(`${protocol.api}: user cancellation never executes the pending tool`, async () => {
		const result = await execute(protocol.api, protocol.chunks(completeArguments, { terminal: false }), { hang: true, cancel: true, tailIdleMs: 1000 });
		assert.equal(result.message.stopReason, "aborted");
		toolCall(result);
		assert.equal(result.executions, 0);
		assert.equal(result.toolResults.length, 0);
		assert.equal(result.outcomes[0].reason, "cancelled");
		assert.equal(result.aborted, true);
	});
}

test("Chat partial tool followed by socket error remains error even after tool_calls finish", async () => {
	const result = await execute("openai-completions", chatTool(partialArguments, { terminal: false }), { socketError: true });
	assert.equal(result.message.stopReason, "error");
	assert.equal(result.message.rawStopReason, "tool_calls");
	assert.equal(result.executions, 0);
	assert.equal(result.toolResults.length, 0);
	toolCall(result);
	assert.equal(result.outcomes[0].reason, "upstream-error");
});

const unsafeStops = [
	{ name: "OpenRouter length.max_tokens", api: "openai-completions", provider: "openrouter", chunks: () => chatTool(completeArguments, { finish: "length", native: "max_tokens" }), stop: "length", raw: "length.max_tokens" },
	{ name: "Chat network_error", api: "openai-completions", chunks: () => chatTool(completeArguments, { finish: "network_error" }), stop: "error", raw: "network_error" },
	{ name: "Responses incomplete", api: "openai-responses", chunks: () => responsesTool(completeArguments, { status: "incomplete" }), stop: "length", raw: "incomplete.max_output_tokens" },
	{ name: "Responses failed", api: "openai-responses", chunks: () => responsesTool(completeArguments, { status: "failed" }), stop: "error", raw: "failed" },
	{ name: "Gemini CONTINUATION", api: "google-generative-ai", chunks: () => geminiTool(completeArguments, { finish: "CONTINUATION" }), stop: "length", raw: "CONTINUATION", tailIdleMs: 25 },
	{ name: "Gemini network_error", api: "google-generative-ai", chunks: () => geminiTool(completeArguments, { finish: "network_error" }), stop: "error", raw: "network_error", tailIdleMs: 25 },
];
for (const item of unsafeStops) {
	test(`${item.name}: even complete, schema-valid tool arguments execute zero times`, async () => {
		const result = await execute(item.api, item.chunks(), { hang: true, provider: item.provider, tailIdleMs: item.tailIdleMs });
		assert.equal(result.message.stopReason, item.stop);
		assert.equal(result.message.rawStopReason, item.raw);
		toolCall(result);
		assert.equal(result.executions, 0);
		if (item.stop === "length") {
			assert.equal(result.toolResults.length, 1);
			assert.equal(result.toolResults[0].isError, true);
		} else assert.equal(result.toolResults.length, 0);
	});
}
