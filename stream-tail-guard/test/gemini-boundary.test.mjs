/** Real Google adapter regressions for the SDK's complete SSE delimiter requirement. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { loadTs } from "./_jiti.mjs";
import { delay, encoder, partition, sse, within } from "./_sse.mjs";

const hostCompat = join(homedir(), ".local/lib/node_modules/@agegr/pi-web/node_modules/@earendil-works/pi-ai/dist/compat.js");
const compat = await import(existsSync(hostCompat) ? pathToFileURL(hostCompat).href : "@earendil-works/pi-ai/compat");
const adapter = compat.googleGenerativeAIApi();
const { createGuardedFetch } = await loadTs("../fetch-guard.ts");
const api = "google-generative-ai";
const model = {
	id: "boundary-test-model", name: "boundary-test-model", api, provider: "guard-test",
	baseUrl: "https://guard.invalid/v1", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
};
const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
const finish = sse(null, {
	candidates: [{ index: 0, content: { role: "model", parts: [{ text: "你好🌍" }] }, finishReason: "STOP" }],
	usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
});
const block = sse(null, { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 } });

function comparable(message) {
	const copy = structuredClone(message);
	delete copy.timestamp;
	delete copy.durationMs;
	return copy;
}

async function consume(chunks, { guard = false, hang = false, delayLastMs = 0, ...options } = {}) {
	let index = 0;
	let cancels = 0;
	let lastDelivered = false;
	const outcomes = [];
	const upstream = new ReadableStream({
		async pull(controller) {
			if (index >= chunks.length) {
				if (!hang) controller.close();
				else return new Promise(() => {});
				return;
			}
			if (index === chunks.length - 1) {
				if (delayLastMs) await delay(delayLastMs);
				if (cancels) return;
				lastDelivered = true;
			}
			const chunk = chunks[index++];
			controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
		},
		cancel() { cancels++; },
	}, { highWaterMark: 0 });
	const baseFetch = async () => new Response(upstream, { headers: { "content-type": "text/event-stream" } });
	const fetch = guard ? createGuardedFetch(baseFetch, { api, ...options, onEnd: (o) => outcomes.push(o) }) : baseFetch;
	const controller = new AbortController();
	try {
		const message = await within(adapter.streamSimple(model, context, {
			apiKey: "synthetic-test-key", reasoning: "off", maxRetries: 0, signal: controller.signal, fetch,
		}).result(), 3000);
		return { message: comparable(message), outcomes, cancels, lastDelivered };
	} finally { controller.abort(); }
}

for (const [name, event, stop] of [["finish", finish, "stop"], ["prompt block", block, "error"]]) {
	for (const newline of ["\n", "\r", "\r\n"]) {
		test(`real Gemini ${name}: ${JSON.stringify(newline)} natural EOF matches without guard, whole and every byte`, async () => {
			const wire = event.replaceAll("\n", newline);
			for (const chunks of [[wire], partition(wire, 1, 1)]) {
				const baseline = await consume(chunks);
				const guarded = await consume(chunks, { guard: true });
				assert.equal(baseline.message.stopReason, stop);
				assert.deepEqual(guarded.message, baseline.message);
				assert.doesNotMatch(guarded.message.errorMessage ?? "", /Incomplete JSON segment/);
				assert.equal(guarded.outcomes[0].bytes, encoder.encode(wire).length);
				if (name === "prompt block") assert.match(guarded.message.errorMessage, /prompt blocked: SAFETY/);
			}
		});
	}

	test(`real Gemini ${name}: final CRLF LF delayed beyond tail idle must arrive before closure`, async () => {
		const wire = event.replaceAll("\n", "\r\n");
		const chunks = [wire.slice(0, -1), "\n"];
		const baseline = await consume(chunks, { delayLastMs: 50 });
		for (const tail of name === "finish" ? [{ tailIdleMs: 10, tailMaxMs: 20 }] : [{}, { tailIdleMs: 10, tailMaxMs: 20 }]) {
			const guarded = await consume(chunks, { guard: true, hang: true, delayLastMs: 50, ...tail });
			assert.equal(guarded.lastDelivered, true);
			assert.deepEqual(guarded.message, baseline.message);
			assert.equal(guarded.message.stopReason, stop);
			assert.equal(guarded.outcomes[0].reason, name === "finish" ? "tail-idle" : "terminal");
			assert.equal(guarded.outcomes[0].pendingEvent, false);
			assert.equal(guarded.outcomes[0].bytes, encoder.encode(wire).length);
			assert.equal(guarded.cancels, 1);
		}
	});

	test(`real Gemini ${name}: natural EOF before final LF preserves the SDK's incomplete-segment error`, async () => {
		const wire = event.replaceAll("\n", "\r\n").slice(0, -1);
		const baseline = await consume([wire]);
		const guarded = await consume(partition(wire, 1, 1), { guard: true, tailIdleMs: 10 });
		assert.equal(baseline.message.stopReason, "error");
		assert.match(baseline.message.errorMessage, /Incomplete JSON segment/);
		assert.deepEqual(guarded.message, baseline.message);
		assert.equal(guarded.outcomes[0].reason, "eof");
		assert.equal(guarded.outcomes[0].pendingEvent, true);
	});
}

test("real Gemini usage after finish also waits for a delayed final CRLF LF beyond idle and max", async () => {
	const finished = finish.replaceAll("\n", "\r\n");
	const usage = sse(null, { usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 5, totalTokenCount: 20 } }).replaceAll("\n", "\r\n");
	const chunks = [finished, usage.slice(0, -1), "\n"];
	const baseline = await consume(chunks, { delayLastMs: 50 });
	const guarded = await consume(chunks, { guard: true, hang: true, delayLastMs: 50, tailIdleMs: 10, tailMaxMs: 20 });
	assert.deepEqual(guarded.message, baseline.message);
	assert.equal(guarded.lastDelivered, true);
	assert.equal(guarded.message.stopReason, "stop");
	assert.equal(guarded.message.usage.totalTokens, 20);
	assert.equal(guarded.outcomes[0].reason, "tail-idle");
	assert.equal(guarded.outcomes[0].bytes, encoder.encode(finished + usage).length);
});

test("real Gemini prompt-block hard boundary excludes same-chunk content and errors after its full CRLF", async () => {
	const wire = block.replaceAll("\n", "\r\n");
	const baseline = await consume([wire]);
	const suffix = sse(null, { error: { code: 400, message: "must not reach SDK", status: "INVALID_ARGUMENT" } });
	for (const chunks of [[wire + suffix], [wire.slice(0, -1), "\n" + suffix], partition(wire + suffix, 1, 1)]) {
		const guarded = await consume(chunks, { guard: true, hang: true });
		assert.deepEqual(guarded.message, baseline.message);
		assert.equal(guarded.outcomes[0].bytes, encoder.encode(wire).length);
		assert.equal(guarded.outcomes[0].terminal, "promptFeedback.blockReason");
	}
});

test("real Gemini mixed delimiters unsupported by the SDK preserve its parsing failure", async () => {
	const wire = block.replaceAll("\n", "\r\n").slice(0, -1) + finish;
	const baseline = await consume([wire]);
	const guarded = await consume(partition(wire, 1, 1), { guard: true, tailIdleMs: 10 });
	assert.deepEqual(guarded.message, baseline.message);
	assert.equal(guarded.outcomes[0].reason, "cancelled", "adapter exits on parse error; fixture then aborts its transport");
	assert.equal(guarded.outcomes[0].inspectionDisabled, "unsupported-event-boundary");
});
