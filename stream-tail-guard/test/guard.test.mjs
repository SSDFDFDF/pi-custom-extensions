import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./_jiti.mjs";
import { controlled, delay, drain, drainBytes, encoder, partition, source, sse, within } from "./_sse.mjs";

const { createGuardedFetch, guardSseBody } = await loadTs("../fetch-guard.ts");
const { SseFramer } = await loadTs("../sse.ts");
const RESP = "openai-responses";
const CHAT = "openai-completions";
const ANTH = "anthropic-messages";
const GEM = "google-generative-ai";
const APIS = [RESP, CHAT, ANTH, GEM];
const RESP_TEXT = sse("response.output_text.delta", { type: "response.output_text.delta", delta: "你好🌏" });
const RESP_DONE = sse("response.completed", { type: "response.completed", response: { status: "completed" } });
const CHAT_TEXT = sse(null, { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] });
const CHAT_FINISH = sse(null, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
const CHAT_USAGE = sse(null, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
const DONE = "data: [DONE]\n\n";
const ANTH_STOP = sse("message_stop", { type: "message_stop" });
const ANTH_ERROR = sse("error", { type: "error", error: { type: "overloaded_error", message: "busy" } });
const GEM_FINISH = sse(null, { candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }] });
const GEM_USAGE = sse(null, { usageMetadata: { totalTokenCount: 12 } });
const GEM_BLOCK = sse(null, { promptFeedback: { blockReason: "SAFETY" } });
const soft = { tailIdleMs: 20, tailMaxMs: 200 };

async function run(chunks, options = {}, sourceOptions = {}) {
	const outcomes = [];
	const upstream = source(chunks, { hang: false, ...sourceOptions });
	const bytes = await drainBytes(guardSseBody(upstream, { api: RESP, ...options, onEnd: (o) => outcomes.push(o) }));
	assert.equal(outcomes.length, 1);
	assert.equal(upstream.locked, false);
	assert.equal(outcomes[0].bytes, bytes.length);
	return { bytes, text: new TextDecoder().decode(bytes), outcome: outcomes[0] };
}

test("api is required at runtime and old/unknown API options are rejected before locking", () => {
	for (const options of [undefined, {}, { api: "openai-codex-responses" }, { api: "other" }]) {
		const upstream = source([]);
		assert.throws(() => guardSseBody(upstream, options), /explicit supported api/);
		assert.equal(upstream.locked, false);
		assert.throws(() => createGuardedFetch(async () => new Response(), options), /explicit supported api/);
	}
	for (const option of [{ tailIdleMs: -1 }, { tailIdleMs: NaN }, { tailMaxMs: 0 }, { tailMaxMs: Infinity }, { maxEventBytes: 0 }, { maxEventBytes: 1.5 }]) {
		assert.throws(() => guardSseBody(source([]), { api: RESP, ...option }), RangeError);
	}
});

test("protocol isolation: each hard marker belongs only to its explicit API", async () => {
	for (const [owner, marker] of [[RESP, RESP_DONE], [CHAT, DONE], [ANTH, ANTH_STOP], [ANTH, ANTH_ERROR], [GEM, GEM_BLOCK]]) {
		for (const api of APIS) {
			const suffix = ": after\n\n";
			const result = await run([marker + suffix], { api });
			assert.equal(result.text, marker + (owner === api ? "" : suffix), `${owner} as ${api}`);
			assert.equal(result.outcome.reason, owner === api ? "terminal" : "eof");
		}
	}
});

test("Responses completed/incomplete/failed/error are forwarded through the exact event boundary", async () => {
	for (const [type, payload] of [
		["response.completed", { response: { status: "completed" } }],
		["response.incomplete", { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }],
		["response.failed", { response: { status: "failed", error: { message: "bad" } } }],
		["error", { message: "provider failure", code: "failed" }],
	]) {
		const marker = sse(type, { type, ...payload });
		let cancels = 0;
		const result = await run([RESP_TEXT + marker + RESP_TEXT + "secret suffix"], {}, { hang: true, onCancel: () => cancels++ });
		assert.equal(result.text, RESP_TEXT + marker);
		assert.equal(result.outcome.terminal, type);
		assert.equal(cancels, 1);
	}
});

test("untyped event names, empty/illegal payloads, and obsolete response.done never terminate", async () => {
	for (const api of [RESP, ANTH]) {
		const name = api === RESP ? "response.completed" : "message_stop";
		for (const data of ["", "data:\n", "data: {}\n", "data: null\n", "data: []\n", "data: broken\n", 'data: {"type":\n']) {
			const event = `event: ${name}\n${data}\n`;
			const result = await run([event + ": retained\n\n"], { api });
			assert.equal(result.text, event + ": retained\n\n");
			assert.equal(result.outcome.reason, "eof");
		}
	}
	for (const payload of [
		{ type: "response.completed" }, { type: "response.incomplete", response: null },
		{ type: "response.completed", response: { output: "invalid" } },
		{ type: "response.done", response: {} }, { type: "error" },
	]) assert.equal((await run([sse("response.completed", payload)])).outcome.reason, "eof");
});

test("typed payload is authoritative; Anthropic additionally needs an adapter-consumable event name", async () => {
	const stale = sse("response.completed", { type: "response.output_text.delta", delta: "still here" });
	assert.equal((await run([stale + RESP_TEXT])).outcome.reason, "eof");
	assert.equal((await run([sse("response.output_text.delta", { type: "response.completed", response: {} })])).outcome.reason, "terminal");
	assert.equal((await run([sse("thread.message.completed", { type: "response.completed", response: {} })])).outcome.reason, "eof");
	for (const event of [
		sse("message_stop", { type: "content_block_delta", delta: {} }),
		sse("ping", { type: "message_stop" }), sse(null, { type: "message_stop" }),
		sse("message_delta", { type: "message_stop" }),
		sse("error", { type: "message_stop" }), sse("message_stop", { type: "error", error: { message: "bad" } }),
		sse("error", { type: "error" }),
	]) {
		const result = await run([event + ": retained\n\n"], { api: ANTH });
		assert.equal(result.outcome.reason, "eof");
		assert.equal(result.text, event + ": retained\n\n");
	}
	assert.equal((await run([ANTH_STOP + "ignored"], { api: ANTH })).outcome.terminal, "message_stop");
});

test("Chat DONE is hard even without a finish and never synthesizes one", async () => {
	const result = await run([CHAT_TEXT + DONE + CHAT_USAGE], { api: CHAT }, { hang: true });
	assert.equal(result.text, CHAT_TEXT + DONE);
	assert.equal(result.outcome.finishReason, undefined);
	assert.equal(result.outcome.terminal, "done");
	// Whitespace is significant to the SDK's exact sentinel comparison.
	assert.equal((await run(["data: [DONE] \n\n"], { api: CHAT })).outcome.reason, "eof");
});

test("usage-only does not hard-close before or after finish, including opt-in soft mode", async () => {
	for (const tail of [{}, soft]) {
		const text = CHAT_USAGE + CHAT_FINISH + CHAT_USAGE + DONE;
		const result = await run([text + "after"], { api: CHAT, ...tail }, { hang: true });
		assert.equal(result.text, text);
		assert.equal(result.outcome.terminal, "done");
	}
	const upstream = controlled();
	upstream.push(CHAT_USAGE);
	const reader = guardSseBody(upstream.stream, { api: CHAT, ...soft }).getReader();
	await reader.read();
	let settled = false;
	const pending = reader.read().then((value) => { settled = true; return value; });
	await delay(50);
	assert.equal(settled, false);
	upstream.push(DONE);
	assert.equal(new TextDecoder().decode((await pending).value), DONE);
	assert.equal((await reader.read()).done, true);
});

test("Gemini only explicit nonempty prompt blocks are hard failures", async () => {
	const result = await run([GEM_BLOCK + "suffix"], { api: GEM }, { hang: true });
	assert.equal(result.text, GEM_BLOCK);
	assert.equal(result.outcome.terminal, "promptFeedback.blockReason");
	for (const blockReason of [null, false, 42, "", "   ", "BLOCK_REASON_UNSPECIFIED"]) {
		assert.equal((await run([sse(null, { promptFeedback: { blockReason } })], { api: GEM })).outcome.reason, "eof");
	}
	assert.equal((await run([sse(null, { promptFeedback: { blockReason: "SAFETY" }, candidates: [{}] })], { api: GEM })).outcome.reason, "eof");
});

test("hard terminal is byte-chunk invariant across BOM, UTF-8, multiline data and every CRLF cut", async () => {
	for (const newline of ["\n", "\r", "\r\n"]) {
		const prefix = ("\ufeff: 中文🌍\n\n" + RESP_TEXT).replaceAll("\n", newline);
		const terminal = 'event: ignored\ndata: {"type":\ndata: "response.completed",\ndata: "response":{"status":"completed"}}\n\n'.replaceAll("\n", newline);
		const wire = encoder.encode(prefix + terminal + RESP_TEXT);
		const expected = encoder.encode(prefix + (newline === "\r\n" ? terminal.slice(0, -1) : terminal));
		const partitions = [[wire], partition(wire, 1, 1)];
		for (let seed = 1; seed <= 35; seed++) partitions.push(partition(wire, seed));
		for (let cut = 0; cut <= wire.length; cut++) partitions.push([wire.subarray(0, cut), wire.subarray(cut)]);
		for (const chunks of partitions) {
			const result = await run(chunks, {}, { hang: true });
			assert.deepEqual(result.bytes, expected, `${JSON.stringify(newline)} chunk count ${chunks.length}`);
			assert.equal(result.outcome.reason, "terminal");
		}
	}
});

test("Gemini hard boundary retains its entire SDK delimiter across every byte split", async () => {
	for (const newline of ["\n", "\r", "\r\n"]) {
		const wire = GEM_BLOCK.replaceAll("\n", newline);
		const input = encoder.encode(wire + GEM_FINISH + "suffix");
		const splits = [[input], partition(input, 1, 1)];
		for (let cut = 0; cut <= input.length; cut++) splits.push([input.subarray(0, cut), input.subarray(cut)]);
		for (const chunks of splits) {
			const result = await run(chunks, { api: GEM }, { hang: true });
			assert.deepEqual(result.bytes, encoder.encode(wire));
			assert.equal(result.outcome.reason, "terminal");
			assert.equal(result.outcome.events, 1);
			assert.equal(result.outcome.pendingEvent, false);
		}
	}
});

test("Gemini pending final CRLF LF is counted by cap and remains pending at natural EOF", async () => {
	const wire = GEM_BLOCK.replaceAll("\n", "\r\n");
	const cap = encoder.encode(wire).length;
	assert.equal((await run(partition(wire, 1, 1), { api: GEM, maxEventBytes: cap })).outcome.reason, "terminal");
	const overflow = await run(partition(wire + GEM_BLOCK, 1, 1), { api: GEM, maxEventBytes: cap - 1 });
	assert.equal(overflow.text, wire + GEM_BLOCK);
	assert.equal(overflow.outcome.reason, "eof");
	assert.equal(overflow.outcome.inspectionDisabled, "max-event-bytes");
	const partial = await run([wire.slice(0, -1)], { api: GEM, tailIdleMs: 1 });
	assert.equal(partial.text, wire.slice(0, -1));
	assert.equal(partial.outcome.reason, "eof");
	assert.equal(partial.outcome.pendingEvent, true);
	assert.equal(partial.outcome.terminal, undefined);
	assert.equal(partial.outcome.events, 0);
});

test("Gemini incompatible delimiters permanently fall back without closing or rewriting bytes", async () => {
	for (const ending of ["\r\n\r", "\n\r", "\n\r\n"]) {
		const wire = GEM_BLOCK.trimEnd() + ending + GEM_BLOCK;
		for (const chunks of [[wire], partition(wire, 1, 1), partition(wire, 11)]) {
			const result = await run(chunks, { api: GEM, tailIdleMs: 1 });
			assert.equal(result.text, wire);
			assert.equal(result.outcome.reason, "eof");
			assert.equal(result.outcome.inspectionDisabled, "unsupported-event-boundary");
		}
	}
});

test("CR dispatches immediately without waiting for its paired LF", async () => {
	const terminal = RESP_DONE.replaceAll("\n", "\r");
	assert.equal((await run([terminal], {}, { hang: true })).text, terminal);
});

test("nonterminal BOM/UTF-8/CRLF and incomplete EOF bytes are preserved exactly", async () => {
	const bytes = encoder.encode("\ufeff" + RESP_TEXT.replaceAll("\n", "\r\n") + 'data: {"broken":"🌍');
	for (let seed = 0; seed < 25; seed++) {
		const result = await run(partition(bytes, seed, seed ? 19 : 1));
		assert.deepEqual(result.bytes, bytes);
		assert.equal(result.outcome.reason, "eof");
	}
	const malformed = Uint8Array.from([...encoder.encode('data: {"type":"response.completed","response":{},"x":"'), 0xff, ...encoder.encode('"}\n\n')]);
	assert.deepEqual((await run([malformed])).bytes, malformed);
	assert.equal((await run([malformed])).outcome.reason, "eof");
});

test("embedded terminal text, unknown fields and unterminated terminal data cannot dispatch", async () => {
	const data = sse(null, { type: "response.output_text.delta", delta: 'data: {"type":"response.completed"}\n\n' });
	for (const text of [data, `: ${RESP_DONE.replaceAll("\n", "\n:")}\n`, `ignored: ${RESP_DONE.replaceAll("\n", "\nignored:")}\n`, RESP_DONE.trimEnd(), 'event: response.completed\ndata: {"type":"response.completed",\n\n']) {
		assert.equal((await run(partition(text, 3, 1))).outcome.reason, "eof");
	}
});

test("diagnostics distinguish empty finishes, null placeholders and partial EOF without recording payloads", async () => {
	const events = [
		sse(null, { choices: [{ finish_reason: null, delta: { content: "sensitive" } }] }),
		sse(null, { choices: [{ finish_reason: "", delta: {} }] }),
		sse(null, { choices: [{ finish_reason: false, delta: {} }] }),
		'data: {"usage":',
	];
	const result = await run(events, { api: CHAT });
	assert.equal(result.outcome.reason, "eof");
	assert.equal(result.outcome.events, 3);
	assert.equal(result.outcome.invalidFinishReasons, 2);
	assert.equal(result.outcome.pendingEvent, true);
	assert.equal(result.outcome.finishReason, undefined);
	assert.doesNotMatch(JSON.stringify(result.outcome), /sensitive/);
});

test("soft tails are disabled by default", async () => {
	for (const [api, finish] of [[CHAT, CHAT_FINISH], [GEM, GEM_FINISH]]) {
		const upstream = controlled();
		upstream.push(finish);
		const reader = guardSseBody(upstream.stream, { api }).getReader();
		await reader.read();
		let settled = false;
		const pending = reader.read().then((value) => { settled = true; return value; });
		await delay(35);
		assert.equal(settled, false);
		await reader.cancel();
		assert.equal((await pending).done, true);
	}
});

test("only the selected protocol's single nonempty string finish activates optional tail idle", async () => {
	for (const [api, finish, reason, usage] of [[CHAT, CHAT_FINISH, "stop", CHAT_USAGE], [GEM, GEM_FINISH, "STOP", GEM_USAGE]]) {
		const result = await run([finish, usage], { api, ...soft }, { hang: true });
		assert.equal(result.text, finish + usage);
		assert.equal(result.outcome.reason, "tail-idle");
		assert.equal(result.outcome.finishReason, reason);
		const foreign = api === CHAT ? GEM : CHAT;
		assert.equal((await run([finish], { api: foreign, ...soft })).outcome.reason, "eof");
	}
});

test("finish diagnostics are bounded without rewriting the wire payload or inventing a missing finish", async () => {
	const longReason = "stop" + "x".repeat(256_000);
	for (const [api, field, reasonField] of [[CHAT, "choices", "finish_reason"], [GEM, "candidates", "finishReason"]]) {
		const event = sse(null, { [field]: [{ [reasonField]: longReason }] });
		const result = await run([event], { api });
		assert.equal(result.text, event);
		assert.equal(result.outcome.finishReason, longReason.slice(0, 120));
		for (const reason of [undefined, "", null]) {
			const missing = await run([sse(null, { [field]: [{ [reasonField]: reason }] })], { api });
			assert.equal(missing.outcome.finishReason, undefined);
			assert.equal(Object.hasOwn(missing.outcome, "finishReason"), false);
		}
	}
});

test("empty, nonstring, non-target and multiple candidates never arm soft closing", async () => {
	for (const [api, field, reasonField] of [[CHAT, "choices", "finish_reason"], [GEM, "candidates", "finishReason"]]) {
		const variants = [[], [null], [{}], ...["", " ", null, false, 0, 5, {}, []].map((reason) => [{ [reasonField]: reason }]),
			[{ [reasonField]: null }, { [reasonField]: "STOP" }], [{ [reasonField]: "STOP" }, {}]];
		for (const candidates of variants) {
			const upstream = controlled();
			const event = sse(null, { [field]: candidates });
			upstream.push(event);
			const reader = guardSseBody(upstream.stream, { api, tailIdleMs: 2, tailMaxMs: 5 }).getReader();
			await reader.read();
			let settled = false;
			const pending = reader.read().then((value) => { settled = true; return value; });
			await delay(8);
			assert.equal(settled, false, JSON.stringify({ api, candidates }));
			upstream.close();
			await pending;
		}
	}
});

test("typed foreign finish and foreign named event cannot arm soft mode", async () => {
	for (const api of [CHAT, GEM]) {
		const payload = api === CHAT ? { choices: [{ finish_reason: "stop" }] } : { candidates: [{ finishReason: "STOP" }] };
		for (const event of [sse(null, { type: "message_delta", ...payload }), sse("error", payload)]) {
			const result = await run([event], { api, ...soft });
			assert.equal(result.outcome.finishReason, undefined);
		}
	}
});

test("partial usage disables timeout until completion, with no lost bytes even beyond max", async () => {
	for (const [api, finish, usage] of [[CHAT, CHAT_FINISH, CHAT_USAGE], [GEM, GEM_FINISH, GEM_USAGE]]) {
		const upstream = controlled();
		upstream.push(finish);
		const outcomes = [];
		const reader = guardSseBody(upstream.stream, { api, tailIdleMs: 10, tailMaxMs: 20, onEnd: (o) => outcomes.push(o) }).getReader();
		assert.equal(new TextDecoder().decode((await reader.read()).value), finish);
		const cut = usage.indexOf(":", 6) + 2;
		upstream.push(usage.slice(0, cut));
		assert.equal(new TextDecoder().decode((await reader.read()).value), usage.slice(0, cut));
		let settled = false;
		const pending = reader.read().then((value) => { settled = true; return value; });
		await delay(55);
		assert.equal(settled, false);
		assert.equal(outcomes.length, 0);
		upstream.push(usage.slice(cut));
		assert.equal(new TextDecoder().decode((await pending).value), usage.slice(cut));
		assert.equal((await within(reader.read())).done, true);
		assert.equal(outcomes[0].reason, "tail-idle");
		assert.equal(outcomes[0].bytes, encoder.encode(finish + usage).length);
	}
});

test("partial tail at natural EOF or transport error is never mistaken for tail-idle", async () => {
	const partial = 'data: {"choices":[],"usage":';
	const result = await run([CHAT_FINISH, partial], { api: CHAT, ...soft });
	assert.equal(result.text, CHAT_FINISH + partial);
	assert.equal(result.outcome.reason, "eof");
	const upstream = controlled();
	const outcomes = [];
	upstream.push(CHAT_FINISH + partial);
	const reader = guardSseBody(upstream.stream, { api: CHAT, ...soft, onEnd: (o) => outcomes.push(o) }).getReader();
	await reader.read();
	const pending = reader.read();
	upstream.error(new Error("partial reset"));
	await assert.rejects(pending, /partial reset/);
	assert.equal(outcomes[0].reason, "upstream-error");
});

test("slow consumer/provider hook time does not count; queued usage/error is read before timers", async () => {
	for (const [api, finish, usage] of [[CHAT, CHAT_FINISH, CHAT_USAGE], [GEM, GEM_FINISH, GEM_USAGE]]) {
		const upstream = controlled();
		const outcomes = [];
		upstream.push(finish);
		const reader = guardSseBody(upstream.stream, { api, tailIdleMs: 8, tailMaxMs: 10, onEnd: (o) => outcomes.push(o) }).getReader();
		await reader.read();
		upstream.push(usage);
		await delay(40); // onProviderStreamEvent awaits here.
		assert.equal(outcomes.length, 0);
		assert.equal(upstream.pulls, 0);
		assert.equal(new TextDecoder().decode((await reader.read()).value), usage);
		const error = sse("error", { error: { message: "late provider error" } });
		upstream.push(error);
		await delay(35);
		assert.equal(new TextDecoder().decode((await reader.read()).value), error);
		let settled = false;
		const pending = reader.read().then((value) => { settled = true; return value; });
		await delay(25);
		assert.equal(settled, false, "provider error must permanently disable soft ending");
		upstream.close();
		await pending;
		assert.equal(outcomes[0].reason, "eof");
	}
});

test("unknown/error/content/repeated finishes after finish permanently disable soft ending", async () => {
	for (const [api, finish, usage, content] of [[CHAT, CHAT_FINISH, CHAT_USAGE, CHAT_TEXT], [GEM, GEM_FINISH, GEM_USAGE, sse(null, { candidates: [{ content: { parts: [{ text: "more" }] } }] })]]) {
		for (const after of [content, finish, sse(null, { extension: true }), sse(null, { error: { message: "late" } }), 'data: malformed\n\n', "event: unknown\n\n", sse(null, { ...JSON.parse(usage.split("data: ")[1]), error: "late" })]) {
			const upstream = controlled();
			upstream.push(finish + after + usage + finish);
			const reader = guardSseBody(upstream.stream, { api, tailIdleMs: 2, tailMaxMs: 5 }).getReader();
			assert.equal(new TextDecoder().decode((await reader.read()).value), finish + after + usage + finish);
			let settled = false;
			const pending = reader.read().then((value) => { settled = true; return value; });
			await delay(10);
			assert.equal(settled, false);
			upstream.close();
			await pending;
		}
	}
});

test("complete heartbeats reset idle but never the cumulative pending-read maximum", async () => {
	const upstream = controlled();
	const outcomes = [];
	upstream.push(CHAT_FINISH);
	const reader = guardSseBody(upstream.stream, { api: CHAT, tailIdleMs: 60, tailMaxMs: 90, onEnd: (o) => outcomes.push(o) }).getReader();
	await reader.read();
	const started = performance.now();
	let heartbeats = 0;
	const ticker = setInterval(() => { if (upstream.cancels === 0) upstream.push(": ping\r\n\r\n"); }, 10);
	try {
		for (;;) {
			const next = await within(reader.read(), 500);
			if (next.done) break;
			heartbeats++;
		}
	} finally { clearInterval(ticker); }
	assert.ok(heartbeats >= 2);
	assert.ok(performance.now() - started < 400);
	assert.equal(outcomes[0].reason, "tail-idle");
	assert.equal(upstream.cancels, 1);
});

test("an exhausted max budget still drains queued usage and a queued provider error", async () => {
	const upstream = controlled();
	upstream.push(CHAT_FINISH + "data: ");
	const reader = guardSseBody(upstream.stream, { api: CHAT, tailIdleMs: 5, tailMaxMs: 10 }).getReader();
	await reader.read();
	const pending = reader.read();
	await delay(30); // Partial data prohibits timeout but consumes pending-read budget.
	upstream.push(CHAT_USAGE.slice(6));
	upstream.push(CHAT_USAGE);
	const error = sse(null, { error: { message: "queued failure" } });
	upstream.push(error);
	assert.equal(new TextDecoder().decode((await pending).value), CHAT_USAGE.slice(6));
	assert.equal(new TextDecoder().decode((await reader.read()).value), CHAT_USAGE);
	assert.equal(new TextDecoder().decode((await reader.read()).value), error);
	const last = reader.read();
	await delay(20);
	upstream.close();
	assert.equal((await last).done, true);
});

test("single-event byte cap is exact, permanent, and never loses or reinterprets bytes", async () => {
	const exact = encoder.encode(RESP_DONE).length;
	assert.equal((await run([RESP_DONE + "suffix"], { maxEventBytes: exact })).outcome.reason, "terminal");
	const wire = RESP_TEXT + RESP_DONE + "data: " + "x".repeat(70) + "\n\n" + RESP_DONE;
	for (const chunks of [[wire], partition(wire, 1, 1), partition(wire, 4)]) {
		const result = await run(chunks, { maxEventBytes: 32 });
		assert.equal(result.text, wire);
		assert.equal(result.outcome.reason, "eof");
		assert.equal(result.outcome.inspectionDisabled, "max-event-bytes");
	}
	const many = ": 你好\n\n".repeat(500) + RESP_DONE;
	assert.equal((await run([many], { maxEventBytes: exact })).outcome.reason, "terminal");
	assert.equal((await run([RESP_DONE], { maxEventBytes: exact - 1 })).outcome.inspectionDisabled, "max-event-bytes");
	const utf8 = ": 你好\n\n";
	assert.ok(utf8.length < encoder.encode(utf8).length);
	assert.equal((await run([utf8], { maxEventBytes: utf8.length })).outcome.inspectionDisabled, "max-event-bytes");
});

test("cap also disables a previously activated soft tail permanently", async () => {
	const upstream = controlled();
	upstream.push(CHAT_FINISH + ":" + "x".repeat(150) + "\n\n" + CHAT_FINISH);
	const outcomes = [];
	const reader = guardSseBody(upstream.stream, { api: CHAT, tailIdleMs: 5, maxEventBytes: 120, onEnd: (o) => outcomes.push(o) }).getReader();
	await reader.read();
	const pending = reader.read();
	await delay(25);
	assert.equal(outcomes.length, 0);
	upstream.close();
	await pending;
	assert.equal(outcomes[0].inspectionDisabled, "max-event-bytes");
});

test("linear scanner handles large unterminated lines and many events delivered byte by byte", () => {
	const scanner = new SseFramer(400_000);
	const text = sse(null, { type: "response.completed", response: { output: [], text: "中".repeat(50_000) } });
	let events = 0;
	const bytes = encoder.encode(text);
	const started = performance.now();
	for (let i = 0; i < bytes.length; i++) scanner.scan(bytes.subarray(i, i + 1), (event) => {
		events++;
		assert.equal(JSON.parse(event.data).response.text.length, 50_000);
		return true;
	});
	assert.equal(events, 1);
	assert.ok(performance.now() - started < 2000, "bounded linear scan should not repeatedly concatenate/rescan the accumulated line");
	const heartbeat = encoder.encode(":\r\n\r\n".repeat(10_000));
	for (let i = 0; i < heartbeat.length; i++) scanner.scan(heartbeat.subarray(i, i + 1), () => { events++; return true; });
	assert.equal(events, 10_001);
});

test("outer HWM 0 neither prefetches nor buffers partial events before forwarding", async () => {
	let pulls = 0;
	const chunks = ['data: {"type":', '"response.output_text.delta",', '"delta":"hi"}\n\n', RESP_DONE, "unread"];
	const upstream = source(chunks, { onPull: () => pulls++ });
	const guarded = guardSseBody(upstream, { api: RESP });
	await delay(15);
	assert.equal(pulls, 0);
	const reader = guarded.getReader();
	await delay(15);
	assert.equal(pulls, 0);
	for (let i = 0; i < 4; i++) {
		assert.equal(new TextDecoder().decode((await reader.read()).value), chunks[i]);
		await delay(8);
		assert.equal(pulls, i + 1);
	}
	assert.equal((await reader.read()).done, true);
	assert.equal(pulls, 4);
});

test("sync and async observers cannot change termination, errors or exactly-once cleanup", async () => {
	for (const asyncObserver of [false, true]) {
		let ends = 0;
		let errors = 0;
		let cancels = 0;
		const failure = new Error("observer exploded");
		const fail = () => { if (asyncObserver) return Promise.reject(failure); throw failure; };
		const upstream = source([RESP_DONE], { onCancel() { cancels++; return Promise.reject(new Error("cancel failed")); } });
		const guarded = guardSseBody(upstream, { api: RESP, onEnd() { ends++; return fail(); }, onError() { errors++; return fail(); } });
		assert.equal(await drain(guarded), RESP_DONE);
		await delay(5);
		assert.equal(ends, 1);
		assert.equal(errors, 1);
		assert.equal(cancels, 1);
		assert.equal(upstream.locked, false);
		const bad = controlled();
		const expected = new Error("socket reset");
		const outcomes = [];
		const reader = guardSseBody(bad.stream, { api: CHAT, ...soft, onEnd(o) { outcomes.push(o); return fail(); }, onError() { return fail(); } }).getReader();
		bad.push(CHAT_FINISH);
		await reader.read();
		const pending = reader.read();
		bad.error(expected);
		await assert.rejects(pending, (error) => error === expected);
		await delay(30);
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0].reason, "upstream-error");
		assert.equal(bad.stream.locked, false);
		assert.equal(bad.cancels, 0);
	}
});

test("pending read cancellation is once-only, preserves reason and releases lock despite hanging cleanup", async () => {
	let reason;
	const upstream = controlled({ onCancel(value) { reason = value; return new Promise(() => {}); } });
	const outcomes = [];
	const reader = guardSseBody(upstream.stream, { api: CHAT, ...soft, onEnd: (o) => outcomes.push(o) }).getReader();
	upstream.push(CHAT_FINISH);
	await reader.read();
	const pending = reader.read();
	const cancel = reader.cancel("user cancelled");
	assert.equal((await pending).done, true);
	assert.equal(reason, "user cancelled");
	assert.equal(upstream.cancels, 1);
	assert.equal(upstream.stream.locked, false);
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].reason, "cancelled");
	// Cancellation returns the underlying cleanup promise; observers/locks do not wait for it.
	void cancel;
	await delay(30);
	assert.equal(outcomes.length, 1);
});

test("cleanup reentrancy cannot duplicate completion or erase its outcome", async () => {
	const ac = new AbortController();
	let reader;
	let cancels = 0;
	const outcomes = [];
	const upstream = source([RESP_DONE], { onCancel() {
		cancels++;
		ac.abort();
		void reader.cancel("reentered");
	} });
	reader = guardSseBody(upstream, { api: RESP, signal: ac.signal, onEnd: (o) => outcomes.push(o) }).getReader();
	assert.equal(new TextDecoder().decode((await reader.read()).value), RESP_DONE);
	assert.equal((await reader.read()).done, true);
	assert.equal(cancels, 1);
	assert.equal(upstream.locked, false);
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].reason, "terminal");
});

test("hard terminal closes even when underlying cancel never resolves and onEnd is slow", async () => {
	const upstream = source([RESP_DONE], { onCancel: () => new Promise(() => {}) });
	let ends = 0;
	const guarded = guardSseBody(upstream, { api: RESP, onEnd: async () => { ends++; await new Promise(() => {}); } });
	assert.equal(await drain(guarded), RESP_DONE);
	assert.equal(ends, 1);
	assert.equal(upstream.locked, false);
});

test("abort signal is observed before consumption and during pending reads; listener removed exactly once", async () => {
	for (const preAbort of [false, true]) {
		const ac = new AbortController();
		let adds = 0;
		let removes = 0;
		const add = ac.signal.addEventListener.bind(ac.signal);
		const remove = ac.signal.removeEventListener.bind(ac.signal);
		ac.signal.addEventListener = (...args) => { adds++; return add(...args); };
		ac.signal.removeEventListener = (...args) => { removes++; return remove(...args); };
		const outcomes = [];
		const upstream = controlled();
		const error = new Error("abort reason");
		if (preAbort) ac.abort(error);
		const reader = guardSseBody(upstream.stream, { api: CHAT, signal: ac.signal, onEnd: (o) => outcomes.push(o) }).getReader();
		const pending = reader.read();
		if (!preAbort) ac.abort(error);
		await assert.rejects(pending, (e) => e === error);
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0].reason, "cancelled");
		assert.equal(upstream.cancels, 1);
		assert.equal(upstream.stream.locked, false);
		assert.equal(adds, preAbort ? 0 : 1);
		assert.equal(removes, adds);
	}
});

test("EOF, terminal and cancel detach their abort listener and do not emit again on later abort", async () => {
	for (const mode of ["eof", "terminal", "cancelled"]) {
		const ac = new AbortController();
		let removes = 0;
		const remove = ac.signal.removeEventListener.bind(ac.signal);
		ac.signal.removeEventListener = (...args) => { removes++; return remove(...args); };
		const outcomes = [];
		const upstream = source(mode === "terminal" ? [RESP_DONE] : [], { hang: mode === "cancelled" });
		const guarded = guardSseBody(upstream, { api: RESP, signal: ac.signal, onEnd: (o) => outcomes.push(o) });
		if (mode === "cancelled") await guarded.cancel(); else await drain(guarded);
		ac.abort();
		assert.equal(removes, 1);
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0].reason, mode);
	}
});

const response = (body, init = {}) => new Response(body, { headers: { "content-type": "text/event-stream" }, ...init });

test("fetch wraps SSE only, preserves metadata, and strips obsolete framing headers", async () => {
	for (const original of [new Response("json"), response("error", { status: 429 }), response(null, { status: 204 }), new Response("text", { headers: { "content-type": "application/x-text/event-stream" } })]) {
		assert.equal(await createGuardedFetch(async () => original, { api: RESP })("https://example.test"), original);
	}
	const original = response(source([RESP_DONE + "suffix"]), { status: 201, statusText: "Created", headers: {
		"content-type": "Text/Event-Stream; charset=utf-8", "content-length": "999", "content-encoding": "gzip", "x-test": "keep",
	} });
	Object.defineProperties(original, { url: { value: "https://example.test/final" }, redirected: { value: true } });
	let pulls = 0;
	const outcomes = [];
	const guarded = await createGuardedFetch(async () => { pulls++; return original; }, { api: RESP, onEnd: (o) => outcomes.push(o) })("https://example.test/start");
	assert.equal(pulls, 1);
	assert.equal(guarded.url, original.url);
	assert.equal(guarded.redirected, true);
	assert.equal(guarded.status, 201);
	assert.equal(guarded.statusText, "Created");
	assert.equal(guarded.headers.get("content-length"), null);
	assert.equal(guarded.headers.get("content-encoding"), null);
	assert.equal(guarded.headers.get("x-test"), "keep");
	assert.equal(await guarded.text(), RESP_DONE);
	assert.equal(outcomes[0].reason, "terminal");
});

test("fetch leaves an unread but already locked SSE body with its existing reader", async () => {
	const original = response(source([RESP_DONE], { hang: false }));
	const reader = original.body.getReader();
	const outcomes = [];
	assert.equal(original.bodyUsed, false);
	assert.equal(original.body.locked, true);
	const result = await createGuardedFetch(async () => original, { api: RESP, onEnd: (o) => outcomes.push(o) })("https://example.test");
	assert.equal(result, original);
	assert.equal(new TextDecoder().decode((await reader.read()).value), RESP_DONE);
	assert.equal((await reader.read()).done, true);
	reader.releaseLock();
	assert.equal(outcomes.length, 0);
});

test("metadata copying failure retains the usable guarded response instead of the locked original", async () => {
	const original = response(source([RESP_DONE + "suffix"]));
	const failure = new Error("response metadata unavailable");
	Object.defineProperty(original, "url", { get() { throw failure; } });
	const errors = [];
	const outcomes = [];
	const result = await createGuardedFetch(async () => original, {
		api: RESP,
		onError: async (error) => { errors.push(error); throw new Error("observer rejected"); },
		onEnd: (o) => outcomes.push(o),
	})("https://example.test");
	assert.notEqual(result, original);
	assert.equal(result.body.locked, false);
	assert.equal(await result.text(), RESP_DONE);
	assert.equal(original.body.locked, false);
	assert.deepEqual(errors, [failure]);
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].reason, "terminal");
});

test("fetch combines options and Request/init abort signals without dropping request properties", async () => {
	for (const abortWhich of ["options", "request", "init"]) {
		const optionAbort = new AbortController();
		const requestAbort = new AbortController();
		const upstream = controlled();
		const outcomes = [];
		let signal;
		const input = new Request("https://example.test", { signal: requestAbort.signal });
		const guardedFetch = createGuardedFetch(async (received, init) => {
			assert.equal(received, input);
			assert.equal(init.headers["x-test"], "keep");
			signal = init.signal;
			return response(upstream.stream);
		}, { api: RESP, signal: optionAbort.signal, onEnd: (o) => outcomes.push(o) });
		const guarded = await guardedFetch(input, { headers: { "x-test": "keep" }, ...(abortWhich === "init" ? { signal: requestAbort.signal } : {}) });
		const pending = guarded.body.getReader().read();
		(abortWhich === "options" ? optionAbort : requestAbort).abort(new Error("combined abort"));
		await assert.rejects(pending, /combined abort/);
		assert.equal(signal.aborted, true);
		assert.equal(outcomes[0].reason, "cancelled");
		assert.equal(upstream.cancels, 1);
	}
});

test("fetch rejection remains the original rejection despite failing observers", async () => {
	const expected = new Error("fetch failed");
	const outcomes = [];
	const guardedFetch = createGuardedFetch(async () => { throw expected; }, {
		api: CHAT, onEnd: async (o) => { outcomes.push(o); throw new Error("observer"); }, onError: () => { throw new Error("observer"); },
	});
	await assert.rejects(guardedFetch("https://example.test"), (e) => e === expected);
	assert.deepEqual(outcomes, [{ reason: "upstream-error", bytes: 0, events: 0, invalidFinishReasons: 0, pendingEvent: false }]);
});
