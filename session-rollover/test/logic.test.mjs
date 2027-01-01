import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { buildSessionContext as piBuildSessionContext } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { AUTH_HEADER, AUTH_HEADER_MESSAGE, CALL, CONTEXT, CREDENTIAL, CREDENTIAL_MESSAGE, CREDENTIAL_ZH, EN_CALL, EN_CALL_MESSAGE, EN_CALL_ACCOUNTING, EN_CALL_ACCOUNTING_MESSAGE, EN_CONTEXT, EN_CONTEXT_MESSAGE, EN_CONTEXT_REACHED_OR_CLOSE, EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE, EN_ROUND_TURNS, EN_ROUND_TURNS_MESSAGE, EN_ASSISTANT_TURNS_80, EN_ASSISTANT_TURNS_80_MESSAGE, PROVIDER, ROUND, SENSITIVE_SESSION_STOPPED, SENSITIVE_SESSION_STOPPED_MESSAGE, SESSION_STOPPED } from "./_errors.mjs";

const registry = Symbol.for("pi.client-mimic.rewrite-service-registry");
let configPath;
beforeEach((t) => {
	const previousRegistry = globalThis[registry];
	globalThis[registry] = new Map();
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(join(tmpdir(), "rollover-test-"));
	t.after(() => {
		if (previousRegistry === undefined) delete globalThis[registry];
		else globalThis[registry] = previousRegistry;
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	});
	process.env.PI_CODING_AGENT_DIR = dir;
	configPath = join(dir, "session-rollover.config.json");
});

const jiti = createJiti(import.meta.url);
const shared = await jiti.import("../../shared/session-limit.ts");
const { default: rollover } = await jiti.import("../index.ts");
const { prepareSummaryOnlyCompaction } = await jiti.import("../context.ts");
const failure = (errorMessage, patch = {}) => ({ role: "assistant", provider: PROVIDER, stopReason: "error", errorMessage, ...patch });

function gatewayError(message) {
	const body = { code: "invalid_request_error", message, type: "invalid_request_error" };
	return failure(`${PROVIDER} API error (400): ${JSON.stringify(body)}`);
}

test("recognize the original gateway messages, including the UI Error: prefix", () => {
	assert.equal(shared.matchSessionLimit(failure(ROUND)), "round-limit");
	assert.equal(shared.matchSessionLimit(failure(`Error: ${ROUND}\n\n[kun-retry-nl] provider returned error`)), "round-limit");
	assert.equal(shared.matchSessionLimit(failure(CALL)), "call-limit");
	assert.equal(shared.matchSessionLimit(failure(`Error: ${CONTEXT}`)), "context-limit");
	assert.equal(shared.matchSessionLimit(failure(CONTEXT.replace('{"code"', '{\n  "code"'))), "context-limit");
});

test("recognize session limit wording, spacing, punctuation and note variants", () => {
	for (const message of [
		"当前会话已达100轮上限，请新开会话继续",
		" 本会话已达到 100 轮的上限, 请直接新开一个会话继续。 (历史记录会保留) ",
		"该会话累计已超过100轮上限！请开启新会话（提示内容有变化）。",
		"当前会话已达到100轮上限\n请创建一个新会话继续对话。",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), "round-limit", message);
	for (const message of [
		"当前会话累计调用次数已达到100次上限，请打开新会话继续！",
		"本会话累计调用已达 100 次上限，请新开会话继续（新的说明）",
		"本会话上下文已接近250k上限, 请新开会话。",
		"该会话的上下文已达到 250 K Tokens 的上限；请直接新开一个会话继续",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), "manual-limit", message);
});

test("reject unrelated quotas, negations, malformed values and instructions that do not require a new session", () => {
	for (const message of [
		"账号已达100轮上限，请新开会话继续", "本会话尚未达到100轮上限，请新开会话继续",
		"当前会话已达1 00轮上限，请新开会话继续", "当前会话已达1000轮上限，请新开会话继续",
		"当前会话已达100轮上限，请稍后重试", "当前会话已达100轮上限，请新开会话继续或稍后重试",
		"当前会话上下文已达到250M上限，请开启新会话", "示例：当前会话已达100轮上限，请新开会话继续",
		"请求失败（当前会话已达100轮上限，请新开会话继续）", null, {}, ["本会话已达100轮上限，请新开会话继续"],
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), undefined, String(message));
});

test("recognize the body even when another extension already appended a retry hint", () => {
	const tagged = `${CALL}\n\n[kun-retry-nl] provider returned error; treating no-limit mode (any error) as retryable.`;
	assert.equal(shared.matchSessionLimit(failure(tagged)), "call-limit");
	assert.equal(shared.matchSessionLimit(failure(`${CONTEXT}\n\n{"code":"server_error"}`)), "context-limit");
});

test("reject other limits, wrong markers, malformed JSON and non-errors", () => {
	for (const error of [
		CALL.replace("100", "1000"), CONTEXT.replace("250K", "250M"), CALL.replace("请新开", "请稍后重试或新开"),
		ROUND.replace("100 轮", "9 轮"), ROUND.replace("当前会话", "其他会话"),
		CALL.replace('"message"', '"detail"'), CALL.replace('"code"', '"other"'),
		CALL.replace('"type":"invalid_request_error"', '"type":"server_error"'),
		CALL.replace('"code":"invalid_request_error"', '"code":"server_error"'),
		// Only one of the two flat markers present is not this gateway's shape.
		CALL.replace('"code":"invalid_request_error",', ""),
		// A different body's message is never read out of an unrelated error envelope.
		`${PROVIDER} API error (400): {"code":"server_error","message":"当前会话已达 100 轮上限，请新开会话继续","type":"server_error"}`,
		`${PROVIDER} API error (400): {"error":{"type":"server_error","message":"当前会话已达 100 轮上限，请新开会话继续"}}`,
		CALL.slice(0, -1), CALL.replace("}", ""),
		`${PROVIDER} API error (400): null`, `${PROVIDER} API error (400): {"code":"invalid_request_error"`,
		// An array-wrapped envelope is a different payload, not this gateway's body.
		`${PROVIDER} API error (400): [${JSON.stringify({ code: "invalid_request_error", message: "当前会话已达 100 轮上限，请新开会话继续", type: "invalid_request_error" })}]`,
		// A nested envelope with an explicit foreign code is another failure class.
		`${PROVIDER} API error (400): {"error":{"type":"invalid_request_error","code":"other","message":"当前会话已达 100 轮上限，请新开会话继续"}}`,
		// A limit clause in prose without any JSON envelope must never rotate an identity.
		"当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）",
		undefined, null, 42,
	]) assert.equal(shared.matchSessionLimit(failure(error)), undefined, String(error));
	for (const patch of [{ role: "user" }, { stopReason: "aborted" }, { stopReason: "stop" }, { errorMessage: 42 }, { errorMessage: {} }]) {
		assert.equal(shared.matchSessionLimit(failure(CALL, patch)), undefined);
	}
});

test("a rejected outer envelope cannot expose a nested body to the scanner", () => {
	const flat = JSON.parse(ROUND.slice(ROUND.indexOf("{")));
	const envelope = { error: flat };
	for (const invalid of [
		JSON.stringify([envelope]), JSON.stringify([null, envelope]),
		JSON.stringify(envelope).slice(0, -1),
		JSON.stringify({ type: "server_error", sample: flat }).slice(0, -1),
		`{"sample":${JSON.stringify(flat)},}`,
		...[42, false, [], {}].map(code => JSON.stringify({ error: { ...flat, code } })),
	]) {
		assert.equal(shared.matchSessionLimit(failure(`429: ${invalid}`)), undefined, invalid);
	}
});

test("any provider and any endpoint shape is recognized", () => {
	const limit = "当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）";
	const flat = JSON.stringify({ code: "invalid_request_error", message: limit, type: "invalid_request_error" });
	const nested = JSON.stringify({ error: { type: "invalid_request_error", message: limit } });
	const nestedNullCode = JSON.stringify({ error: { type: "invalid_request_error", code: null, message: limit } });
	// Pi formats failures differently per API; all of these must match.
	for (const errorMessage of [
		`jcpx-tmp API error (400): ${flat}`,
		`OpenAI API error (400): ${flat}`,
		`openrouter API error (400): ${flat}`,
		`Azure OpenAI API error (400): ${flat}`,
		`relay-2 API error (400): ${flat}`,
		`400: ${flat}`,
		`429: ${flat}`,
		`Error: ${PROVIDER} API error (400): ${flat}`,
		flat,
		nested,
		nestedNullCode,
		`400: ${nested}`,
		`anthropic API error (400): ${nested}`,
		// Prose containing braces before the real body must not stop the scan.
		`Request failed {retry} — relay API error (400): ${flat}`,
	]) assert.equal(shared.matchSessionLimit(failure(errorMessage)), "round-limit", errorMessage);
	// The provider field is never inspected.
	for (const provider of ["jcpx-tmp", "openai", "anthropic", "other-relay", "", undefined]) {
		assert.equal(shared.matchSessionLimit(failure(ROUND, { provider })), "round-limit", String(provider));
	}
});

test("unrelated real-world failures never rotate an identity", () => {
	for (const errorMessage of [
		'OpenAI API error (400): {"error":{"message":"Your input exceeds the context window of this model","type":"invalid_request_error","code":"context_length_exceeded"}}',
		"prompt is too long: 213462 tokens > 200000 maximum",
		'relay API error (400): {"error":{"message":"Invalid value for tool","type":"invalid_request_error"}}',
		'relay API error (400): {"code":"invalid_request_error","message":"账号已达 100 轮上限，请新开会话继续","type":"invalid_request_error"}',
		'relay API error (400): {"code":"invalid_request_error","message":"当前会话已达 100 轮上限","type":"invalid_request_error"}',
		'relay API error (400): {"code":"invalid_request_error","message":"当前会话已达 100 轮上限，请稍后重试","type":"invalid_request_error"}',
		'relay API error (400): {"code":"invalid_request_error","message":"当前会话已达 1000 轮上限，请新开会话继续","type":"invalid_request_error"}',
	]) assert.equal(shared.matchSessionLimit(failure(errorMessage)), undefined, errorMessage);
});

test("recognize English session-limit bodies, including trailing kun-retry-nl text", () => {
	const tagged = `${EN_CALL} [kun-retry-nl] provider returned error; treating no-limit mode (any error) as retryable.`;
	assert.equal(shared.matchSessionLimit(failure(tagged)), "call-limit");
	assert.equal(shared.matchSessionLimit(gatewayError(`${EN_CALL_MESSAGE}\n`)), "call-limit");
	assert.equal(shared.matchSessionLimit(gatewayError("This session has reached its limit of 100 API calls. Start a new session to continue (Previously approved records are unaffected).")), "call-limit");
	assert.equal(shared.matchSessionLimit(failure(`429: ${EN_CALL}`)), "call-limit");
	assert.equal(shared.matchSessionLimit(failure(EN_CALL, { provider: "pirten" })), "call-limit");
	const nested = JSON.stringify({ error: { type: "invalid_request_error", message: EN_CALL_MESSAGE } });
	assert.equal(shared.matchSessionLimit(failure(`openai API error (429): ${nested}`)), "call-limit");
	assert.equal(shared.matchSessionLimit(gatewayError("This session has reached its limit of 100 API calls. Please start a new session to continue.")), "call-limit");
	for (const message of [
		"The current session reached the limit of 100 calls; open a new session to continue the conversation. (Earlier records are kept.)",
		"Current session exceeded its limit of 100 API calls. Create a new session.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), "manual-limit", message);
	for (const message of [
		"This session has reached its limit of 100 rounds. Start a new session to continue.",
		"Current session exceeded 100 turns limit, please open a new session.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), "round-limit", message);
	assert.equal(shared.matchSessionLimit(failure(`${EN_CONTEXT} [kun-retry-nl] provider returned error`)), "context-limit");
	assert.equal(shared.matchSessionLimit(gatewayError(`${EN_CONTEXT_MESSAGE}\n`)), "context-limit");
	for (const message of [
		"This session's context is approaching the 250K limit. Start a new session to continue.",
		"This session is approaching its 250K context limit. Please start a new session to continue.",
		"This session has reached its context limit of 250K tokens. Please open a new session to continue.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), "context-limit", message);
});

test("recognize reached-or-close 250K context limit with the full exemption note", () => {
	const nested = JSON.stringify({ error: { type: "invalid_request_error", message: EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE } });
	for (const error of [
		EN_CONTEXT_REACHED_OR_CLOSE,
		`Error: relay API error (400): ${EN_CONTEXT_REACHED_OR_CLOSE}`,
		`429: ${nested}`,
		`${EN_CONTEXT_REACHED_OR_CLOSE}\n[kun-retry-nl] provider returned error`,
	]) assert.equal(shared.matchSessionLimit(failure(error)), "context-limit", error);
	assert.equal(shared.matchSessionLimit(gatewayError(EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replaceAll(" ", "\n"))), "context-limit");
	assert.equal(shared.matchSessionLimit(gatewayError(EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.toUpperCase())), "context-limit");
});

test("reached-or-close wording still requires a session, exact 250K limit and new-session instruction", () => {
	for (const text of [
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("This session", "Your account"),
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("has reached", "has not reached"),
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("is close", "is not close"),
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("250K", "2500K"),
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("250K", "250M"),
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("250K", "2 50K"),
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("Start a new session to continue.", "Retry later."),
		EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE.replace("Start a new session to continue.", "Start a new session to continue or retry later."),
		`${EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE} You can try again later.`,
		`${EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE} Wait a minute.`,
		`${EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE} ${"x".repeat(241)}`,
	]) assert.equal(shared.matchSessionLimit(gatewayError(text)), undefined, text);
	assert.equal(shared.matchSessionLimit(failure(EN_CONTEXT_REACHED_OR_CLOSE_MESSAGE)), undefined, "plain text is not an error body");
	assert.equal(shared.matchSessionLimit(failure(EN_CONTEXT_REACHED_OR_CLOSE.replace('"code":"invalid_request_error"', '"code":"server_error"'))), undefined);
});

test("100 API calls with accounting note is recognized without accepting retry instructions", async (t) => {
	for (const error of [EN_CALL_ACCOUNTING, `Error: ${EN_CALL_ACCOUNTING}`, `${EN_CALL_ACCOUNTING}\n[kun-retry-nl] provider returned error`]) {
		assert.equal(shared.matchSessionLimit(failure(error)), "call-limit");
	}
	assert.equal(shared.matchSessionLimit(gatewayError(EN_CALL_ACCOUNTING_MESSAGE.replaceAll(" ", "\n"))), "call-limit");
	const nested = JSON.stringify({ error: { type: "invalid_request_error", message: EN_CALL_ACCOUNTING_MESSAGE } });
	assert.equal(shared.matchSessionLimit(failure(`other API error (429): ${nested}`)), "call-limit");
	for (const text of [
		EN_CALL_ACCOUNTING_MESSAGE.replace("100 API", "1000 API"),
		EN_CALL_ACCOUNTING_MESSAGE.replace("This session", "Your account"),
		EN_CALL_ACCOUNTING_MESSAGE.replace("has reached", "has not reached"),
		EN_CALL_ACCOUNTING_MESSAGE.replace("Start a new session to continue.", "Retry later."),
		EN_CALL_ACCOUNTING_MESSAGE.replace("retries may count.", "retries may count. Retry later."),
		EN_CALL_ACCOUNTING_MESSAGE.replace("Previously approved records are unaffected.", "You may retry later."),
	]) assert.equal(shared.matchSessionLimit(gatewayError(text)), undefined, text);
	const rotate = t.mock.fn(() => ({ rotated: true }));
	const compact = t.mock.fn();
	const h = await enabledHarness({ rotate, compact });
	assert.ok(h.end(failure(EN_CALL_ACCOUNTING))?.message, "below thresholds: rotate + native retry");
	assert.equal(rotate.mock.callCount(), 1);
	assert.equal(compact.mock.callCount(), 0);
});

test("reject English non-session quotas, wrong numbers, missing instructions and retry alternatives", () => {
	for (const message of [
		"Your account has reached its limit of 100 API calls. Start a new session to continue.",
		"Account limit of 100 API calls reached. Start a new session to continue.",
		"This session has reached its limit of 1000 API calls. Start a new session to continue.",
		"This session has reached its limit of 1 00 API calls. Start a new session to continue.",
		"This session has not reached its limit of 100 API calls. Start a new session to continue.",
		"This session has reached its limit of 100 API calls. Retry later.",
		"This session has reached its limit of 100 API calls.",
		"This session has reached its limit of 100 API calls. Start a new session or retry later.",
		"This session has reached its limit of 100 API calls. Start a new session to continue or wait a minute.",
		"This session has reached its limit of 250M context. Start a new session to continue.",
		"Example: This session has reached its limit of 100 API calls. Start a new session to continue.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), undefined, message);
});

test("recognize 100 turns with Completed turns tail and session-stopped envelopes", () => {
	assert.equal(shared.matchSessionLimit(failure(EN_ROUND_TURNS)), "round-limit");
	assert.equal(shared.matchSessionLimit(failure(`${EN_ROUND_TURNS} [kun-retry-nl] provider returned error`)), "round-limit");
	assert.equal(shared.matchSessionLimit(gatewayError(`${EN_ROUND_TURNS_MESSAGE}\n`)), "round-limit");
	// Arbitrary non-retry reassurance sentences after "Start a new session to continue" are allowed.
	for (const tail of ["", "Completed turns are unaffected.", "Your progress is saved.", "Completed turns remain available and your pass rate is preserved."]) {
		assert.equal(shared.matchSessionLimit(gatewayError(`This session has reached its limit of 100 turns. Start a new session to continue. ${tail}`.trim())), "round-limit", tail);
	}
	// Still reject if the tail offers a retry-later or retry-now branch, or wrong counts.
	for (const bad of [
		"This session has reached its limit of 100 turns. Start a new session to continue, or retry after a few minutes.",
		"This session has reached its limit of 100 turns. Start a new session to continue or try again now.",
		"This session has reached its limit of 100 turns. Start a new session to continue. You can retry later.",
		"This session has reached its limit of 1000 turns. Start a new session to continue. Completed turns are unaffected.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(bad)), undefined, bad);

	assert.equal(shared.matchSessionLimit(failure(SESSION_STOPPED)), "session-stopped");
	assert.equal(shared.matchSessionLimit(failure(`${SESSION_STOPPED} [kun-retry-nl] provider returned error`)), "session-stopped");
	assert.equal(shared.matchSessionLimit(failure(SENSITIVE_SESSION_STOPPED)), "session-stopped");
	assert.equal(shared.matchSessionLimit(failure(`${SENSITIVE_SESSION_STOPPED} [kun-retry-nl] provider returned error`)), "session-stopped");
	for (const text of [
		SENSITIVE_SESSION_STOPPED_MESSAGE.replace("confidential or restricted sensitive information", "confidential data"),
		SENSITIVE_SESSION_STOPPED_MESSAGE.replace("A failed session may affect your pass rate and concurrency tier. ", ""),
	]) assert.equal(shared.matchSessionLimit(gatewayError(text)), "session-stopped", text);
	for (const text of [
		"This session was stopped because it may contain confidential information. You can retry later or start a new session.",
		"This session was stopped due to a network timeout. Remove that material and start a new session.",
		"This session was stopped because it may contain restricted confidential data. Wait 10 minutes, then start a new session.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(text)), undefined, text);
	// Not confused with ordinary transient errors.
	assert.equal(shared.matchSessionLimit(gatewayError("Session service temporarily stopped responding. Try again later.")), undefined);
});

test("session-stopped rotates identity, enables redaction and requests one native retry without compacting", async () => {
	let rotations = 0;
	let compactions = 0;
	const h = harness({ rotate: { rotated: true } });
	globalThis[registry].get("pi-session").rotateSessionIdentity = () => { rotations++; return { rotated: true }; };
	const origCompact = h.ctx.compact;
	h.ctx.compact = (...a) => { compactions++; return origCompact?.(...a); };
	h.hooks.get("session_start")({}, h.ctx);
	await h.command("on");
	const result = h.end(failure(SESSION_STOPPED));
	assert.ok(result?.message, "returns replacement for native retry");
	assert.equal(rotations, 1, "rotated remote identity");
	assert.equal(compactions, 0, "did not compact");
	assert.equal(h.aborted.length, 0, "not aborted");
	assert.equal(h.sent.length, 0, "no continuation follow-up");
	assert.ok(result.message.errorMessage.includes("[session-rollover]"));
	// The offending recent tool result itself is omitted on outbound copies, toolCallId intact.
	const key = "sk-" + "Q1w2E3r4T5y6U7i8O9p0A1s2";
	const out = await h.hooks.get("context")({ type: "context", messages: [{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: `token ${key}` }] }] }, h.ctx);
	assert.ok(out?.messages && !JSON.stringify(out.messages).includes(key) && !JSON.stringify(out.messages).includes("token"), "triggering tool result omitted on fresh identity");
	assert.equal(out.messages[0].toolCallId, "t1");
});

test("new confidential/restricted session stop progressively omits tool outputs across 3 attempts without touching history", async () => {
	let rotations = 0;
	const rotate = () => { rotations++; return { rotated: true }; };
	const h = await enabledHarness({ rotate });
	// Reproduce L14 / L16 / L18 style batches: user -> batch -> batch -> last parallel batch.
	const makeBatch = (prefix, count) => [
		{ role: "assistant", content: Array.from({ length: count }, (_, i) => ({ type: "toolCall", id: `${prefix}${i}`, name: "bash", arguments: { command: "cat evidence.json" } })), stopReason: "toolUse" },
		...Array.from({ length: count }, (_, i) => ({ role: "toolResult", toolCallId: `${prefix}${i}`, toolName: "bash", content: [{ type: "text", text: `confidential binary dump ${prefix}${i} ${prefix === "c" ? "password: 123456" : ""}` }] })),
	];
	const history = [
		{ role: "user", content: "do task" },
		...makeBatch("a", 1),
		...makeBatch("b", 1),
		...makeBatch("c", 2),
	];
	const snapshot = structuredClone(history);
	const render = () => {
		const input = structuredClone(history);
		return h.hooks.get("context")({ messages: input }, h.ctx)?.messages ?? input;
	};

	const runAttempt = (expectedOmittedIds, notOmittedIds) => {
		assert.ok(h.end(failure(SENSITIVE_SESSION_STOPPED))?.message);
		const out = render();
		for (const id of expectedOmittedIds) {
			const tr = out.find(m => m.toolCallId === id);
			assert.ok(tr, `pairing kept for ${id}`);
			assert.equal(tr.content[0].text, "【该工具输出可能包含敏感资料限制已省略；请不要原样重读，请改用摘要或跳过二进制提取证据文件】", `exact placeholder on ${id}`);
			assert.ok(!JSON.stringify(tr.content).includes("binary dump"), `original content omitted on ${id}`);
		}
		for (const id of notOmittedIds) {
			const tr = out.find(m => m.toolCallId === id);
			assert.ok(JSON.stringify(tr.content).includes("binary dump"), `${id} still present`);
		}
		assert.deepEqual(history, snapshot, "in-memory history untouched");
	};

	// Attempt 1: only last batch (c0, c1); earlier a0, b0 still available.
	runAttempt(["c0", "c1"], ["a0", "b0"]);
	// Attempt 2: last 4 batches -> all a0, b0, c0, c1 now omitted.
	runAttempt(["c0", "c1", "a0", "b0"], []);
	// Attempt 3: still all omitted, credentials redacted.
	runAttempt(["c0", "c1", "a0", "b0"], []);
	assert.equal(h.aborted.length, 0);

	const fourth = failure(SENSITIVE_SESSION_STOPPED);
	assert.equal(h.end(fourth), undefined, "fourth failure after three attempts stops");
	assert.equal(fourth.errorMessage, SENSITIVE_SESSION_STOPPED, "untouched error, no nl hint");
	assert.equal(h.aborted.length, 1);
	assert.equal(rotations, 3, "rotated before each of the three attempts");
	assert.equal(h.sent.length, 0, "no compaction follow-up");

	// Fresh input resets omission and budget: new tool results reach the model again.
	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	assert.deepEqual(render(), history, "no omission left after fresh user input");
	assert.ok(h.end(failure(SENSITIVE_SESSION_STOPPED))?.message);
	assert.equal(rotations, 4);
});

test("omitToolResultsForAttempt handles non-contiguous batches separated by text replies and attempt 3 scope", () => {
	const messages = [
		{ role: "user", content: "q" },
		{ role: "toolResult", toolCallId: "old", content: "old output" },
		{ role: "assistant", content: "interim text", stopReason: "stop" },
		{ role: "user", content: "next" },
		{ role: "toolResult", toolCallId: "t1", content: "one" },
		{ role: "toolResult", toolCallId: "t2", content: "two" },
		{ role: "toolResult", toolCallId: "t3", content: "three" },
	];
	const a1 = shared.omitToolResultsForAttempt(messages, 1, new Set());
	assert.deepEqual([...a1.omittedIds].map(k => k.slice(5)).sort(), ["t1", "t2", "t3"], "all three contiguous parallel tool results in last batch");
	assert.equal(a1.messages[2].content, "interim text");
	assert.ok(a1.messages[5].content !== "two");
	// Attempt 1 excludes last batch only; older pre-last-user batch untouched until attempt 3.
	const mixed = [
		{ role: "user", content: "q" },
		{ role: "toolResult", toolCallId: "cur0", content: "cur" },
		{ role: "assistant", content: "text", stopReason: "stop" },
		{ role: "toolResult", toolCallId: "cur1", content: "later cur" },
	];
	const onlyLast = shared.omitToolResultsForAttempt(mixed, 1, new Set());
	assert.deepEqual([...onlyLast.omittedIds], ["call:cur1"]);
	const attempt3 = shared.omitToolResultsForAttempt(mixed, 3, new Set());
	assert.deepEqual([...attempt3.omittedIds].sort(), ["call:cur0", "call:cur1"], "attempt >=3 omits every tool result in current user turn");
});

test("a trailing retry hint still leaves the first complete body readable", () => {
	const hinted = `${CALL}\n\n[kun-retry-nl] provider returned error; treating no-limit mode (any error) as retryable.`;
	assert.equal(shared.matchSessionLimit(failure(hinted)), "call-limit");
	// A second JSON object appended after the hint must not shadow the real body.
	assert.equal(shared.matchSessionLimit(failure(`${CALL}\n\n{"code":"server_error"}`)), "call-limit");
	assert.equal(shared.matchSessionLimit(failure(`${CONTEXT}\n\n{"code":"server_error"}`)), "context-limit");
});

test("recognize credential blocks in new English and legacy Chinese wording", () => {
	const tagged = `${CREDENTIAL} [kun-retry-nl] provider returned error; treating no-limit mode (any error) as retryable.`;
	assert.equal(shared.matchSessionLimit(failure(tagged)), "credential-block");
	assert.equal(shared.matchSessionLimit(failure(CREDENTIAL_ZH)), "credential-block");
	assert.equal(shared.matchSessionLimit(failure(`Error: ${CREDENTIAL}`)), "credential-block");
	const nested = JSON.stringify({ error: { type: "invalid_request_error", message: CREDENTIAL_MESSAGE } });
	assert.equal(shared.matchSessionLimit(failure(`jcpx-tmp API error (400): ${nested}`)), "credential-block");
	assert.equal(shared.matchSessionLimit(gatewayError("本会话已检测到疑似真实密钥或敏感违规内容，后续请求已自动中止；请清理后新开会话继续（账号未受影响）")), "credential-block");
	for (const message of [
		"This request was blocked because it contains a private key. Remove or redact it and try again, or start a new session.",
		"Request blocked: suspected API key detected. Please redact it or open a new session.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), "credential-block", message);
	for (const message of [
		"API key authentication is temporarily unavailable",
		"Invalid API key provided",
		"API Key 所属分组已删除",
		"Failed to validate API key",
		"This request may contain an API key",
		"Remove the API key from your request and try again.",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), undefined, message);
});

test("auth header compliance blocks are distinct from credential blocks and ordinary auth errors", () => {
	for (const error of [AUTH_HEADER, `Error: ${AUTH_HEADER}`, `${AUTH_HEADER}\n[kun-retry-nl] provider returned error`]) {
		assert.equal(shared.matchSessionLimit(failure(error)), "auth-header-block");
	}
	const nested = JSON.stringify({ error: { type: "invalid_request_error", message: AUTH_HEADER_MESSAGE } });
	assert.equal(shared.matchSessionLimit(failure(`other API error (429): ${nested}`)), "auth-header-block");
	for (const message of [
		"This request contains authorization header code. Such code cannot be transmitted. Remove the snippet.",
		"本请求包含认证请求头代码，出于隐私要求不能转发，请排除相关文件或片段。",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), "auth-header-block", message);
	for (const message of [
		"Invalid Authorization header", "Missing authentication header code", "Bearer token expired",
		"Authorization header code is invalid. Remove the invalid syntax.",
		"This request includes authentication header code. Exclude the file or snippet.",
		"The service cannot be forwarded. Remove the file or snippet.",
		"This request does not contain authentication header code. Such code cannot be forwarded. Exclude the snippet.",
		"本请求不包含认证请求头代码，此类代码不能转发，请排除片段。",
	]) assert.equal(shared.matchSessionLimit(gatewayError(message)), undefined, message);
	assert.equal(shared.matchSessionLimit(failure(AUTH_HEADER_MESSAGE)), undefined, "JSON envelope required");
});

test("auth header block excludes complete code before one native retry, without rotation or compaction", async (t) => {
	const rotate = t.mock.fn(() => ({ rotated: true }));
	const compact = t.mock.fn();
	const h = await enabledHarness({ rotate, compact });
	const source = "Authorization: Bearer ...\npassword: 123456\nconst ok = 1;";
	const messages = [{ role: "user", content: source }];
	assert.equal(h.hooks.get("context")({ messages }, h.ctx), undefined, "not a proactive scan");
	const message = failure(AUTH_HEADER);
	const result = h.end(message);
	assert.ok(result?.message.errorMessage.includes(shared.RETRYABLE_HINT));
	assert.ok(result.message.errorMessage.startsWith(AUTH_HEADER));
	assert.equal(message.errorMessage, AUTH_HEADER, "original kept");
	assert.equal(shared.isSessionLimitMarked(message), true);
	assert.equal(shared.isSessionLimitMarked(result.message), true);
	assert.equal(shared.isAuthHeaderRecovery(h.ctx.sessionManager), true);
	const cleaned = h.hooks.get("context")({ messages }, h.ctx);
	assert.equal(cleaned.messages[0].content, `${shared.REDACTED_MARKER}\n${shared.REDACTED_MARKER}\nconst ok = 1;`);
	assert.equal(messages[0].content, source);
	assert.equal(rotate.mock.callCount(), 0);
	assert.equal(compact.mock.callCount(), 0);
	assert.equal(h.sent.length, 0);
	assert.equal(h.aborted.length, 0);
	await h.command("status");
	assert.match(h.notices.at(-1).text, /已接续 1\/3.*连续被拒 0 次/);

	assert.equal(h.end(failure(AUTH_HEADER)), undefined, "no second retry on the same block");
	assert.equal(h.aborted.length, 1);
	await h.command("status");
	assert.match(h.notices.at(-1).text, /已接续 1\/3.*连续被拒 1 次/);
	assert.match(h.notices.at(-1).text, /停止原因.*排除认证头代码后仍被网关拒绝/);
	assert.equal(rotate.mock.callCount(), 0);
	assert.equal(compact.mock.callCount(), 0);

	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	assert.equal(shared.isAuthHeaderRecovery(h.ctx.sessionManager), false);
	assert.equal(h.hooks.get("context")({ messages }, h.ctx), undefined, "fresh input resets cleanup");
	assert.ok(h.end(failure(AUTH_HEADER))?.message, "fresh input gets a fresh attempt");
});

test("auth header recovery coordination clears on success, off and shutdown", async () => {
	for (const action of ["success", "off", "shutdown"]) {
		const h = await enabledHarness();
		h.hooks.get("context")({ messages: [{ role: "user", content: "Authorization: Bearer ..." }] }, h.ctx);
		assert.ok(h.end(failure(AUTH_HEADER))?.message);
		assert.equal(shared.isAuthHeaderRecovery(h.ctx.sessionManager), true);
		if (action === "success") h.end({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "resumed" }] });
		if (action === "off") await h.command("off");
		if (action === "shutdown") h.hooks.get("session_shutdown")({}, h.ctx);
		assert.equal(shared.isAuthHeaderRecovery(h.ctx.sessionManager), false, action);
	}
});

test("completed auth cleanup does not contaminate later ordinary recovery chains", async () => {
	const h = await enabledHarness();
	h.hooks.get("context")({ messages: [{ role: "user", content: "Authorization: Bearer ..." }] }, h.ctx);
	assert.ok(h.end(failure(AUTH_HEADER))?.message);
	h.end({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] });
	assert.equal(shared.isAuthHeaderRecovery(h.ctx.sessionManager), false);
	assert.ok(h.end(failure(CALL))?.message);
	assert.ok(h.end(failure(CALL))?.message, "ordinary second retry not mistaken for auth cleanup failure");
	assert.equal(h.aborted.length, 0);
	await h.command("status");
	assert.match(h.notices.at(-1).text, /累计接续 3 次.*已接续 2\/3.*连续被拒 1 次/);
});

test("auth cleanup with an empty or thinking-only response stops without resubmitting", async () => {
	for (const content of [[], [{ type: "text", text: " " }], [{ type: "thinking", thinking: "..." }]]) {
		const h = await enabledHarness();
		h.hooks.get("context")({ messages: [{ role: "user", content: "Authorization: Bearer ..." }] }, h.ctx);
		assert.ok(h.end(failure(AUTH_HEADER))?.message);
		h.end({ role: "assistant", stopReason: "stop", content });
		assert.equal(h.aborted.length, 1);
		assert.match(h.notices.at(-1).text, /未收到有效回复/);
	}
});

test("auth header cleanup failure stops even if the rejection type changes", async (t) => {
	for (const error of [AUTH_HEADER, CREDENTIAL, SESSION_STOPPED, CALL, CONTEXT, "HTTP 503: service unavailable"]) {
		const rotate = t.mock.fn(() => ({ rotated: true }));
		const compact = t.mock.fn();
		const h = await enabledHarness({ rotate, compact });
		h.hooks.get("context")({ messages: [{ role: "user", content: "Authorization: Bearer ..." }] }, h.ctx);
		assert.ok(h.end(failure(AUTH_HEADER))?.message);
		const rejected = failure(error);
		assert.equal(h.end(rejected), undefined, error);
		assert.equal(rejected.errorMessage, error);
		assert.equal(h.aborted.length, 1);
		assert.equal(rotate.mock.callCount(), 0);
		assert.equal(compact.mock.callCount(), 0);
		assert.equal(h.sent.length, 0);
		await h.command("status");
		assert.match(h.notices.at(-1).text, /已接续 1\/3.*连续被拒 1 次/);
		assert.match(h.notices.at(-1).text, /排除认证头代码后仍被网关拒绝/);
	}
});

test("auth header block stops without budget use when off or no matching source is visible", async (t) => {
	for (const [enabled, content, reason] of [
		[false, "Authorization: Bearer ...", /自动接续未开启/],
		[true, "read this", /未在出站上下文中找到/],
		[true, "password: 123456", /未在出站上下文中找到/],
	]) {
		const rotate = t.mock.fn(() => ({ rotated: true }));
		const compact = t.mock.fn();
		const h = harness({ rotate, compact });
		h.hooks.get("session_start")({}, h.ctx);
		if (enabled) await h.command("on");
		h.hooks.get("context")({ messages: [{ role: "user", content }] }, h.ctx);
		const message = failure(AUTH_HEADER);
		assert.equal(h.end(message), undefined);
		assert.equal(message.errorMessage, AUTH_HEADER);
		assert.equal(h.aborted.length, 1);
		assert.equal(rotate.mock.callCount(), 0);
		assert.equal(compact.mock.callCount(), 0);
		assert.equal(h.sent.length, 0);
		assert.match(h.notices.at(-1).text, reason);
		await h.command("status");
		assert.match(h.notices.at(-1).text, /已接续 0\/3.*连续被拒 0 次/);
		assert.match(h.notices.at(-1).text, reason);
	}
});

test("auth header cleanup respects native retry settings, budget and user cancellation", async () => {
	for (const getSettings of [
		() => ({ retry: { enabled: false } }),
		() => ({ retry: { maxRetries: 0 } }),
		() => { throw new Error("unavailable"); },
	]) {
		const h = await enabledHarness({ getSettings });
		h.hooks.get("context")({ messages: [{ role: "user", content: "Authorization: Bearer ..." }] }, h.ctx);
		assert.equal(h.end(failure(AUTH_HEADER)), undefined);
		assert.equal(h.aborted.length, 1);
		await h.command("status");
		assert.match(h.notices.at(-1).text, /已接续 0\/3/);
	}
	const h = await enabledHarness();
	h.hooks.get("context")({ messages: [{ role: "user", content: "Authorization: Bearer ..." }] }, h.ctx);
	assert.equal(h.end(failure(AUTH_HEADER), { signal: AbortSignal.abort() }), undefined);
	assert.equal(h.aborted.length, 0);
	for (let i = 0; i < 3; i++) assert.ok(h.end(failure(CREDENTIAL))?.message);
	assert.equal(h.end(failure(AUTH_HEADER)), undefined);
	assert.match(h.notices.at(-1).text, /预算已用尽/);
});

test("auth header exclusion removes complete example and reference entries, not just values", () => {
	for (const input of [
		"Authorization: Bearer ...", '"Authorization": "Bearer ${token}"',
		'"Authorization": "Bearer " + token', "Authorization: [REDACTED]",
		"Proxy-Authorization: Basic ***", 'headers.set("Authorization", "Bearer abc123")',
		'Authorization: process.env.TOKEN', 'headers["Authorization"] = "Bearer " + token',
	]) {
		const messages = [{ role: "user", content: input }];
		const cleaned = shared.excludeAuthHeaderContext(messages);
		assert.equal(cleaned.exclusions, 1, input);
		assert.ok(cleaned.messages[0].content.includes(shared.REDACTED_MARKER), input);
		assert.doesNotMatch(cleaned.messages[0].content, /authorization|Bearer|process\.env|\[REDACTED\]/iu, input);
		assert.equal(messages[0].content, input);
		assert.equal(shared.excludeAuthHeaderContext(cleaned.messages).messages, cleaned.messages, "idempotent");
	}
	for (const input of [
		'Authorization: "Bearer " + makeToken(user, secretPart), Accept: "json"',
		'request.set("Authorization", "Bearer " + token).set("Accept", "json")',
		'Authorization:\n  "Bearer " + token',
		'Authorization: "Bearer " +\n  token',
		'Authorization: "Bearer " + makeToken(\n  user, secretPart)\nkeep',
	]) {
		const cleaned = shared.excludeAuthHeaderContext([{ role: "user", content: input }]);
		assert.ok(cleaned.exclusions > 0, input);
		assert.equal(cleaned.messages[0].content, shared.REDACTED_MARKER, "whole line/block excluded, no expression fragments");
	}
	const messages = [
		{ role: "system", content: "Authorization: Bearer ..." },
		{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "test", arguments: { headers: { Authorization: "Bearer ...", Accept: "json" } } }] },
		{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "Authorization: Bearer ...\nkeep" }] },
	];
	const before = structuredClone(messages);
	const cleaned = shared.excludeAuthHeaderContext(messages);
	assert.equal(cleaned.exclusions, 2);
	assert.equal(cleaned.messages[0], messages[0]);
	assert.equal(cleaned.messages[1].content[0].id, "t1");
	assert.deepEqual(cleaned.messages[1].content[0].arguments.headers, { Accept: "json" });
	assert.equal(cleaned.messages[2].toolCallId, "t1");
	assert.equal(cleaned.messages[2].content[0].text, `${shared.REDACTED_MARKER}\nkeep`);
	assert.deepEqual(messages, before);
});

test("redactCredentials masks complete literal snippets and preserves unrelated text", () => {
	const fakeKey = "sk-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
	const source = [
		`const apiKey = "${fakeKey}";`,
		`// Authorization: Bearer ${fakeKey}`,
		"-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----",
		"token = \"ghp_abcdefghijklmnopqrstuvwxyz0123\"",
		"aws = AKIAIOSFODNN7EXAMPLE",
		"jwt = eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
		"const url = process.env.API_KEY_URL;",
		"password = validatePasswordInput",
		'apiKey: "<REDACTED>"',
		'placeholder = "API_KEY"',
	].join("\n");
	const { text, redactions } = shared.redactCredentials(source);
	assert.ok(redactions >= 6, `redactions=${redactions}`);
	assert.ok(!text.includes(fakeKey));
	assert.ok(!text.includes("MIIEpAIBAAKCAQEA"));
	assert.ok(!text.includes("ghp_abcdefghijklmnopqrstuvwxyz"));
	assert.ok(!text.includes("AKIAIOSFODNN7EXAMPLE"));
	assert.ok(!text.includes("eyJhbGciOiJIUzI1NiIs"));
	assert.ok(text.includes("process.env.API_KEY_URL"), "variable references are kept");
	assert.ok(text.includes("validatePasswordInput"), "identifier assignments are kept");
	assert.ok(text.includes('"<REDACTED>"') && text.includes('"API_KEY"'), "placeholders are kept");
	assert.ok(text.includes(shared.REDACTED_MARKER), "requested Chinese marker used");
	assert.ok(text.includes("const ") && text.includes("// "), "surrounding source text retained");
	assert.ok(!text.includes("const apiKey") && !text.includes("// Authorization:"), "complete sensitive snippet removed");
	assert.equal(shared.redactCredentials(text).redactions, 0, "idempotent");
});

test("simple redaction handles common literal assignments, key prefixes and preserves references", () => {
	for (const input of [
		"password: 123456", "PASSWORD=123456", 'password = "hunter2"', "passwd: 'short'",
		'api_key = "abcdefgh"', 'clientSecret: "abc123"', 'accessToken: "abc123"',
		'Authorization: Bearer abc123', '"Authorization": "Basic dXNlcjpwYXNz"',
		"Proxy-Authorization: Token abc123", "secret: abc123", "private_key: 'short'",
		"AIza" + "A".repeat(35), "glpat-" + "a".repeat(20), "npm_" + "a".repeat(36),
		"hf_" + "a".repeat(30), "gsk_" + "a".repeat(20), "sk_live_" + "a".repeat(16),
	]) {
		assert.equal(shared.redactCredentials(input).text, shared.REDACTED_MARKER, input);
		assert.equal(shared.redactCredentials(shared.redactCredentials(input).text).redactions, 0);
	}
	for (const input of [
		"password: string", "password: string | null", "password: Optional[str]", "token?: string",
		"password = validatePasswordInput", "password = process.env.PASSWORD1", "token = req.token1",
		"token_count: 12", "max_tokens: 4096", "promptTokens: 100", "is_secret: true",
		"password: ${DB_PASSWORD}", 'apiKey: "<REDACTED>"', 'apiKey: "YOUR_API_KEY"',
		'password: "***"', 'password: "---"', "password: " + shared.REDACTED_MARKER,
		"Basic auth and a Bearer token", 'headers.get("Authorization")',
	]) assert.deepEqual(shared.redactCredentials(input), { text: input, redactions: 0 }, input);
});

test("structured outbound redaction keeps tool IDs, unrelated fields, and original records", () => {
	const messages = [
		{ role: "system", content: "password: 123456" },
		{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "test", arguments: { password: 123456, user: "Ada", max_tokens: 20 } }] },
		{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: 'password: "hunter2"' }] },
	];
	const before = structuredClone(messages);
	const redacted = shared.redactContextMessages(messages);
	assert.equal(redacted[0], messages[0]);
	assert.equal(redacted[1].content[0].id, "t1");
	assert.deepEqual(redacted[1].content[0].arguments, { password: shared.REDACTED_MARKER, user: "Ada", max_tokens: 20 });
	assert.equal(redacted[2].toolCallId, "t1");
	assert.equal(redacted[2].content[0].text, shared.REDACTED_MARKER);
	assert.deepEqual(messages, before, "no mutation of history or executable arguments");
	assert.equal(shared.redactContextMessages(redacted), redacted, "idempotent copies");
	assert.equal(shared.redactContextMessages([{ role: "assistant", content: [{ type: "toolCall", id: "t2", name: "test", arguments: { password: "string" } }] }])[0].content[0].arguments.password, "string", "type words are not secret values");
});

test("credential block retries without rotation and redacts the next outbound context", async (t) => {
	const rotate = t.mock.fn(() => ({ rotated: true }));
	const h = await enabledHarness({ rotate });
	assert.ok(typeof h.hooks.get("context") === "function", "context hook registered");
	const message = failure(taggedCredential());
	const result = h.end(message);
	assert.ok(result?.message, "rewritten for native retry");
	assert.ok(result.message.errorMessage.startsWith(message.errorMessage));
	assert.ok(result.message.errorMessage.includes(shared.RETRYABLE_HINT));
	assert.doesNotMatch(result.message.errorMessage, /identity rotated|fresh session/);
	assert.equal(shared.isSessionLimitMarked(message), true);
	assert.equal(shared.isSessionLimitMarked(result.message), true);
	assert.equal(rotate.mock.callCount(), 0, "identity is not rotated on credential blocks");
	assert.equal(h.aborted.length, 0, "native retry is used rather than abort");
	assert.equal(h.sent.length, 0, "no continuation follow-up");

	const key = "sk-" + "Z9y8X7w6V5u4T3s2R1q0P9o8";
	const messages = [
		{ role: "user", content: [{ type: "text", text: "read this" }] },
		{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { cmd: `echo ${key}` } }], stopReason: "toolUse" },
		{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: `output ${key}` }] },
	];
	const first = await h.hooks.get("context")({ type: "context", messages }, h.ctx);
	assert.ok(first?.messages, "redacted messages returned");
	assert.ok(JSON.stringify(first.messages).includes(shared.REDACTED_MARKER));
	assert.ok(!JSON.stringify(first.messages).includes(key), "key removed from outbound context");
	assert.ok(JSON.stringify(messages).includes(key), "in-memory input untouched");

	// A new user message clears the redaction flag until another credential block.
	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	const afterInput = await h.hooks.get("context")({ type: "context", messages }, h.ctx);
	assert.equal(afterInput, undefined, "no redaction after a fresh user request");
});

test("credential block respects maxContinuations budget and off switch", async () => {
	const h = harness();
	h.hooks.get("session_start")({}, h.ctx);
	assert.equal(h.end(failure(CREDENTIAL)), undefined, "off by default");
	await h.command("on");
	for (let i = 0; i < 3; i++) assert.ok(h.end(failure(CREDENTIAL))?.message);
	assert.equal(h.end(failure(CREDENTIAL)), undefined, "fourth one stops");
	assert.equal(h.aborted.length, 1);
	assert.match(h.notices.at(-1).text, /密钥|凭据|拦截/);
	assert.ok(!h.notices.at(-1).text.includes("更换远端会话"));
});

function taggedCredential() {
	return `${CREDENTIAL} [kun-retry-nl] provider returned error; treating no-limit mode (any error) as retryable.`;
}

test("retry hint keeps the original error and is idempotent", () => {
	const hinted = shared.withRetryHint(CALL);
	assert.ok(hinted.startsWith(CALL));
	assert.ok(hinted.includes(shared.RETRYABLE_HINT));
	assert.equal(shared.withRetryHint(hinted), hinted);
	assert.equal(shared.isSessionLimitMarked(hinted), false, "the hint alone is not a marker");
});

test("marks are per object, never text", () => {
	const message = failure(CALL);
	assert.equal(shared.isSessionLimitMarked(message), false);
	shared.markSessionLimit(message);
	assert.equal(shared.isSessionLimitMarked(message), true);
	assert.equal(shared.isSessionLimitMarked({ ...message }), false);
	assert.equal(shared.isSessionLimitMarked(null), false);
	assert.equal(shared.isSessionLimitMarked(CALL), false);
});

function harness({
	id = "pi-session",
	rotate = () => ({ rotated: true }),
	getSettings = () => ({ retry: { enabled: true } }),
	tokens = 10_000,
	compact,
} = {}) {
	const hooks = new Map();
	const events = new Map();
	const toggles = [];
	const notices = [];
	const statuses = [];
	const sent = [];
	const aborted = [];
	let command;
	const ctx = {
		sessionManager: { getSessionId: () => id },
		hasUI: true,
		ui: {
			notify: (text, level) => notices.push({ text, level }),
			setStatus: (key, text) => statuses.push({ key, text }),
		},
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens, contextWindow: 272_000, percent: 1 }),
		abort() { aborted.push(true); },
		compact,
	};
	rollover({
		getSettings,
		on: (name, handler) => hooks.set(name, handler),
		events: {
			emit: (name, data) => { toggles.push(data); events.get(name)?.(data); },
			on: (name, handler) => { events.set(name, handler); },
		},
		registerCommand: (name, options) => { assert.equal(name, "rollover"); command = options; },
		sendUserMessage: (content, options) => sent.push({ content, options }),
		sendMessage: (message, options) => {
			if (options?.triggerTurn) sent.push({ content: "", customType: message.customType, message, options });
		},
	});
	if (rotate) {
		globalThis[registry].set(id, {
			version: 1,
			activeProfile: () => "test",
			ownsSession: manager => manager === ctx.sessionManager,
			rotateSessionIdentity: rotate,
		});
	}
	return {
		hooks, toggles, notices, statuses, sent, ctx, aborted, events,
		complete: command.getArgumentCompletions,
		command: (args) => command.handler(args, ctx),
		end: (message, patch = {}) => hooks.get("message_end")({ message }, { ...ctx, ...patch }),
	};
}

async function enabledHarness(options) {
	const h = harness(options);
	h.hooks.get("session_start")({}, h.ctx);
	await h.command("on");
	return h;
}

test("argument completion returns full commands, including normalized global prefixes", () => {
	const h = harness();
	const values = prefix => h.complete(prefix)?.map(item => item.value);
	assert.deepEqual(values(""), ["on", "off", "status", "global on", "global off", "global status"]);
	assert.deepEqual(values("o"), ["on", "off"]);
	assert.deepEqual(values("g"), ["global on", "global off", "global status"]);
	assert.deepEqual(values("  GLOBAL   O"), ["global on", "global off"]);
	assert.deepEqual(values("global st"), ["global status"]);
	assert.equal(h.complete("global off extra"), null);
	assert.equal(existsSync(configPath), false);
});

test("footer follows calls, continuations and compaction even with notifications disabled", () => {
	writeFileSync(configPath, JSON.stringify({ globalEnabled: true, notify: false, callLimit: 17, maxContinuations: 5 }));
	let pending;
	const h = harness({ compact: callbacks => { pending = callbacks; } });
	const footer = () => h.statuses.at(-1).text;
	h.hooks.get("session_start")({}, h.ctx);
	h.hooks.get("turn_start")({}, h.ctx);
	h.hooks.get("after_provider_response")({ status: 500 }, h.ctx);
	assert.deepEqual(h.statuses, [{ key: "rollover", text: "↻G 0/5 0/17" }]);
	h.hooks.get("after_provider_response")({ status: 200 }, h.ctx);
	assert.equal(footer(), "↻G 0/5 1/17");
	h.end(failure(CALL));
	assert.equal(footer(), "↻G 1/5 0/17", "below thresholds: rotate immediately, no compaction");
	h.end(failure(CONTEXT));
	assert.equal(footer(), "↻G 2/5 0/17 压缩中");
	pending.onComplete({ summary: "s" });
	h.hooks.get("input")({ source: "extension" }, h.ctx);
	assert.equal(footer(), "↻G 2/5 0/17");
	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	assert.equal(footer(), "↻G 0/5 0/17");
	h.hooks.get("session_shutdown")({}, h.ctx);
	assert.equal(footer(), undefined);
	assert.deepEqual(h.notices, []);
});

test("a stale UI cannot interrupt recovery or cache a failed footer update", async () => {
	const h = await enabledHarness();
	const stale = () => { throw new Error("disposed UI"); };
	const result = h.end(failure(CALL), { ui: { notify: stale, setStatus: stale } });
	assert.ok(result.message);
	assert.equal(h.statuses.at(-1).text, "↻S 0/3 0/95");
	h.hooks.get("turn_start")({}, h.ctx);
	assert.equal(h.statuses.at(-1).text, "↻S 1/3 0/95");
});

test("off by default: no rotation, no rewrite, no compaction, no toggle noise", async () => {
	const h = harness();
	h.hooks.get("session_start")({}, h.ctx);
	for (const arg of ["", "status", "off", "unknown"]) await h.command(arg);
	assert.deepEqual(h.toggles, []);
	assert.deepEqual(h.statuses, []);
	assert.equal(existsSync(configPath), false);
	let compacted = 0;
	const result = h.end(failure(CALL), { compact: () => { compacted++; } });
	assert.equal(result, undefined);
	assert.equal(compacted, 0);
	assert.deepEqual(h.sent, []);
});

test("global commands persist only the switch, keep other fields and take precedence over local commands", async () => {
	const fields = { callLimit: 17, maxContinuations: 5, extra: { preserve: true } };
	writeFileSync(configPath, JSON.stringify(fields));
	const h = await enabledHarness();
	h.hooks.get("after_provider_response")({ status: 200 }, h.ctx);
	assert.equal(h.statuses.at(-1).text, "↻S 0/5 1/17");
	await h.command("GLOBAL   ON");
	assert.equal(h.statuses.at(-1).text, "↻G 0/5 1/17");
	assert.deepEqual(JSON.parse(readFileSync(configPath)), { ...fields, globalEnabled: true });
	assert.equal(h.notices.at(-1).text, "接续：全局已启用");
	await h.command("off");
	assert.equal(h.notices.at(-1).level, "warning");
	await h.command("global status");
	assert.match(h.notices.at(-1).text, /成功调用 1\/17/);
	assert.deepEqual(h.toggles.map(t => [t.enabled, t.globalEnabled]), [[true, false], [true, true]]);
	await h.command("global off");
	assert.equal(h.statuses.at(-1).text, undefined);
	assert.deepEqual(JSON.parse(readFileSync(configPath)), { ...fields, globalEnabled: false });
	assert.deepEqual(h.toggles.map(t => [t.enabled, t.globalEnabled]), [[true, false], [true, true], [false, false]]);
	await h.command("on");
	assert.match(h.notices.at(-1).text, /已启用（仅当前会话）/);
});

test("a headless agent starts enabled, keeps its own budget and picks up an external global off", async () => {
	const main = harness();
	main.hooks.get("session_start")({}, main.ctx);
	await main.command("global on");
	const child = harness({ id: "child" });
	child.ctx.hasUI = false;
	child.hooks.get("session_start")({ reason: "fork" }, child.ctx);
	assert.deepEqual(child.toggles.map(t => t.enabled), [true]);
	for (let i = 0; i < 3; i++) {
		child.hooks.get("turn_start")({}, child.ctx);
		assert.ok(child.end(failure(CALL)).message);
	}
	child.hooks.get("turn_start")({}, child.ctx);
	assert.equal(child.end(failure(CALL)), undefined);
	assert.ok(main.end(failure(CALL)).message);
	await main.command("global off");
	child.hooks.get("turn_start")({}, child.ctx);
	assert.deepEqual(child.toggles.map(t => t.enabled), [true, false]);
	assert.deepEqual(child.notices, []);
	assert.deepEqual(child.statuses, []);
});

test("a malformed config is never overwritten and non-boolean values do not opt in", async () => {
	const h = harness();
	for (const invalid of ["{broken", "[]", "null"]) {
		writeFileSync(configPath, invalid);
		h.hooks.get("session_start")({}, h.ctx);
		await h.command("global on");
		assert.equal(h.notices.at(-1).level, "error");
		assert.equal(readFileSync(configPath, "utf8"), invalid);
	}
	writeFileSync(configPath, JSON.stringify({ globalEnabled: "true" }));
	h.hooks.get("turn_start")({}, h.ctx);
	assert.deepEqual(h.toggles, []);
});

test("turn_start picks up config repair and deletion without recreating the file", () => {
	const h = harness();
	writeFileSync(configPath, "{broken");
	h.hooks.get("session_start")({}, h.ctx);
	writeFileSync(configPath, JSON.stringify({ globalEnabled: true, callLimit: 12 }));
	h.hooks.get("turn_start")({}, h.ctx);
	assert.equal(h.statuses.at(-1).text, "↻G 0/3 0/12");
	rmSync(configPath);
	h.hooks.get("turn_start")({}, h.ctx);
	assert.deepEqual(h.toggles.map(t => t.enabled), [true, false]);
	assert.equal(h.statuses.at(-1).text, undefined);
	assert.equal(existsSync(configPath), false);
});

test("numeric config keeps existing conversion, flooring and fallback rules", async () => {
	const h = harness();
	for (const [value, expected] of [["5.9", 5], [1.1, 1], [true, 1], [false, 95], ["", 95], [-1, 95], [0.9, 95]]) {
		writeFileSync(configPath, JSON.stringify({ globalEnabled: true, callLimit: value }));
		await h.command("status");
		assert.equal(h.statuses.at(-1).text, `↻G 0/3 0/${expected}`, JSON.stringify(value));
	}
});

test("switching scope preserves pending compaction; only its first callback continues", async () => {
	let pending;
	const h = await enabledHarness({ compact: callbacks => { pending = callbacks; } });
	h.end(failure(CONTEXT));
	await h.command("global on");
	assert.equal(h.statuses.at(-1).text, "↻G 1/3 0/95 压缩中");
	writeFileSync(configPath, JSON.stringify({ globalEnabled: true, continuePrompt: "updated" }));
	pending.onComplete({ summary: "first" });
	pending.onComplete({ summary: "duplicate" });
	pending.onError(new Error("late failure"));
	assert.equal(h.sent.length, 1); assert.equal(h.sent[0].customType, "session-rollover-continue");
	assert.match(h.notices.at(-1).text, /上下文已整理，已更换全新远端会话标识/);
	assert.equal(h.statuses.at(-1).text, "↻G 1/3 0/95");
});

test("disabled, re-enabled and shut down agents ignore stale compaction callbacks", async () => {
	const main = harness();
	main.hooks.get("session_start")({}, main.ctx);
	for (const action of ["other agent disables", "off then on", "shutdown"]) {
		await main.command("global on");
		let pending;
		const child = harness({ id: "child", compact: callbacks => { pending = callbacks; } });
		child.hooks.get("session_start")({}, child.ctx);
		child.end(failure(CONTEXT));
		if (action === "other agent disables") await main.command("global off");
		if (action === "off then on") {
			await child.command("global off");
			await child.command("global on");
		}
		if (action === "shutdown") child.hooks.get("session_shutdown")({}, child.ctx);
		pending.onComplete({ summary: "stale" });
		assert.deepEqual(child.sent, [], action);
		assert.equal(child.statuses.at(-1).text, action === "off then on" ? "↻G 0/3 0/95" : undefined, action);
	}
});

test("round caps and regex-only matches rotate, compact and continue even below the call thresholds", async () => {
	const order = [];
	const h = await enabledHarness({
		tokens: 30_000,
		rotate: () => { order.push("rotate"); return { rotated: true }; },
		compact: callbacks => { order.push("compact"); callbacks.onComplete({ summary: "s" }); },
	});
	const limits = [
		[failure(ROUND), /100 轮上限/],
		[gatewayError("本会话已达到100轮上限,请新开会话继续"), /100 轮上限/],
		[gatewayError("本会话累计调用已达100次上限，请新开会话继续"), /会话上限/],
		[gatewayError("当前会话上下文接近250K上限，请新开会话继续"), /会话上限/],
	];
	for (const [message, label] of limits) {
		h.hooks.get("input")({ source: "interactive" }, h.ctx);
		const before = order.length;
		assert.equal(h.end(message), undefined);
		assert.deepEqual(order.slice(before), ["compact", "rotate"], String(message.errorMessage));
		assert.match(h.notices.at(-2).text, /先整理摘要并打包前序记录/);
		assert.match(h.notices.at(-1).text, /上下文已整理，已更换全新远端会话标识/);
	}
	assert.equal(h.sent.length, limits.length, "one continuation per recognized limit");
	assert.equal(h.sent.at(-1).customType, "session-rollover-continue"); assert.equal(h.sent.at(-1).options.triggerTurn, true);
	await h.command("status");
	assert.match(h.notices.at(-1).text, /已接续 1\/3/);
});

test("reached-or-close context limit compacts below local thresholds and stops an immediate repeat", async () => {
	const order = [];
	const h = await enabledHarness({
		tokens: 10_000,
		rotate: () => { order.push("rotate"); return { rotated: true }; },
		compact: callbacks => { order.push("compact"); callbacks.onComplete({ summary: "s" }); },
	});
	const original = failure(EN_CONTEXT_REACHED_OR_CLOSE);
	assert.equal(h.end(original), undefined);
	assert.deepEqual(order, ["compact", "rotate"]);
	assert.equal(original.errorMessage, EN_CONTEXT_REACHED_OR_CLOSE, "original error is not rewritten for native or nl retry");
	assert.match(h.notices.at(-2).text, /250K 上下文上限/);
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0].customType, "session-rollover-continue");
	assert.equal(h.aborted.length, 0);
	assert.equal(h.end(failure(EN_CONTEXT_REACHED_OR_CLOSE)), undefined);
	assert.deepEqual(order, ["compact", "rotate"], "no second compaction or rotation before a valid reply");
	assert.equal(h.sent.length, 1);
	assert.equal(h.aborted.length, 1);
	assert.match(h.notices.at(-1).text, /再次触发 250K 上下文上限/);
});

test("a session Pi cannot compact continues with the fresh identity; real failures stop", async () => {
	for (const [reason, expected] of [
		["Nothing to compact (session too small)", 1],
		["Already compacted", 1],
		["Compaction cancelled", 0],
		["Summarization failed: 500", 0],
	]) {
		const h = await enabledHarness({ tokens: 250_000, compact: callbacks => callbacks.onError(new Error(reason)) });
		assert.equal(h.end(failure(CONTEXT)), undefined);
		assert.equal(h.sent.length, expected, reason);
		assert.doesNotMatch(h.statuses.at(-1).text, /压缩中/, reason);
		assert.match(h.notices.at(-1).text, expected ? /没有可压缩的历史.*更换全新远端标识/ : /压缩未完成.*停止自动接续/, reason);
	}
});

test("missing or throwing context usage leaves the token count unknown", async () => {
	const h = await enabledHarness();
	for (const getContextUsage of [() => null, () => ({ tokens: null }), () => { throw new Error("not ready"); }]) {
		assert.ok(h.end(failure(CALL), { getContextUsage }).message);
		assert.match(h.notices.at(-1).text, /上下文 未知 tokens/);
	}
});

test("unreadable native retry settings stop both retry paths before changing state", async (t) => {
	const rotate = t.mock.fn(() => ({ rotated: true }));
	const h = await enabledHarness({ rotate, getSettings: () => { throw new Error("unavailable"); } });
	for (const error of [CALL, CREDENTIAL]) {
		const message = failure(error);
		assert.equal(h.end(message), undefined);
		assert.equal(shared.isSessionLimitMarked(message), false);
		assert.equal(h.notices.at(-1).level, "error");
		assert.match(h.notices.at(-1).text, /无法读取 Pi 原生重试设置/);
	}
	assert.equal(h.aborted.length, 2);
	assert.equal(rotate.mock.callCount(), 0);
	assert.equal(h.statuses.at(-1).text, "↻S 0/3 0/95");
});

test("disabled native retry keeps redaction only until the next user input", async () => {
	const h = await enabledHarness({ getSettings: () => ({ retry: { maxRetries: 0 } }) });
	const messages = [{ role: "user", content: "Bearer " + "example".repeat(2) }];
	const context = () => h.hooks.get("context")({ messages }, h.ctx);
	assert.equal(h.end(failure(CREDENTIAL)), undefined);
	assert.equal(h.aborted.length, 1);
	assert.match(h.notices.at(-1).text, /脱敏仅在本轮有效/);
	assert.equal(h.statuses.at(-1).text, "↻S 0/3 0/95");
	assert.ok(context().messages[0].content.includes(shared.REDACTED_MARKER));
	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	assert.equal(context(), undefined);
});

test("hitting either exact call-limit threshold compacts without consulting retry settings", async (t) => {
	writeFileSync(configPath, JSON.stringify({ callLimit: 1, compactAtTokens: 500 }));
	const getSettings = t.mock.fn();
	for (const tokens of [499, 500]) {
		const h = await enabledHarness({ tokens, getSettings, compact: options => options.onComplete({ summary: "ok" }) });
		if (tokens === 499) h.hooks.get("after_provider_response")({ status: 200 }, h.ctx);
		assert.equal(h.end(failure(CALL)), undefined);
		assert.equal(h.sent.length, 1);
	}
	assert.equal(getSettings.mock.callCount(), 0);
});

test("call limit below thresholds: rotate, then one native retry with the original error kept", async (t) => {
	const rotate = t.mock.fn(() => ({ rotated: true }));
	const h = await enabledHarness({ tokens: 30_000, rotate });
	const message = failure(CALL);
	const result = h.end(message);
	assert.equal(rotate.mock.callCount(), 1);
	assert.equal(rotate.mock.calls[0].arguments[0], h.ctx.sessionManager);
	assert.equal(result.message.errorMessage.startsWith(CALL), true);
	assert.ok(result.message.errorMessage.includes(shared.RETRYABLE_HINT));
	assert.equal(shared.isSessionLimitMarked(message), true, "original object marked for Pi's in-place copy");
	assert.equal(shared.isSessionLimitMarked(result.message), true);
	assert.deepEqual(h.sent, []);
	assert.match(h.notices.at(-1).text, /远端会话已更换/);
	assert.match(h.notices.at(-1).text, /成功调用 0 次/);
});

test("compaction runs before rotation, and compaction is followed by one continuation", async () => {
	const order = [];
	const h = await enabledHarness({
		tokens: 250_138,
		rotate: () => { order.push("rotate"); return { rotated: true }; },
		compact: (options) => { order.push("compact"); options.onComplete({ summary: "s" }); },
	});
	assert.equal(h.end(failure(CONTEXT)), undefined);
	assert.deepEqual(order, ["compact", "rotate"]);
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0].customType, "session-rollover-continue");
	assert.equal(h.sent[0].options.triggerTurn, true);
	assert.equal(h.sent[0].options.deliverAs, "followUp");
	assert.match(h.notices.at(-1).text, /上下文已整理，已更换全新远端会话标识/);
});

test("a rejected rotation, a failed compaction and an exhausted budget all stop without retrying", async () => {
	const rejected = await enabledHarness({ rotate: () => ({ rotated: false, reason: "lock timeout" }) });
	assert.equal(rejected.end(failure(CALL)), undefined);
	assert.match(rejected.notices.at(-1).text, /lock timeout/);
	assert.equal(rejected.notices.at(-1).level, "error");
	assert.deepEqual(rejected.sent, []);
	assert.equal(rejected.aborted.length, 1);

	const failed = await enabledHarness({ tokens: 250_000, compact: (options) => options.onError(new Error("Compaction cancelled")) });
	failed.end(failure(CONTEXT));
	assert.deepEqual(failed.sent, []);
	assert.match(failed.notices.at(-1).text, /Compaction cancelled/);

	const exhausted = await enabledHarness();
	for (let i = 0; i < 3; i++) assert.ok(exhausted.end(failure(CALL)).message);
	assert.equal(exhausted.end(failure(CALL)), undefined);
	assert.match(exhausted.notices.at(-1).text, /停止自动接续/);
	assert.equal(exhausted.aborted.length, 1);
});

test("a new user request resets the budget; extension-sent continuations do not", async () => {
	const h = await enabledHarness();
	for (let i = 0; i < 3; i++) h.end(failure(CALL));
	assert.equal(h.end(failure(CALL)), undefined);
	h.hooks.get("input")({ source: "extension" }, h.ctx);
	assert.equal(h.end(failure(CALL)), undefined, "continuation must not bypass the budget");
	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	assert.ok(h.end(failure(CALL)).message);
});

test("new input during compaction discards the prior follow-up and its outcome", async () => {
	let pending;
	const h = await enabledHarness({ compact: options => { pending = options; } });
	for (const finish of [() => pending.onComplete({ summary: "old" }), () => pending.onError(new Error("stale"))]) {
		h.end(failure(EN_ROUND_TURNS));
		assert.match(h.statuses.at(-1).text, /压缩中/);
		h.hooks.get("input")({ source: "interactive" }, h.ctx);
		finish();
		assert.equal(h.sent.length, 0);
		assert.equal(h.statuses.at(-1).text, "↻S 0/3 0/95");
		await h.command("status");
		assert.doesNotMatch(h.notices.at(-1).text, /停止原因/);
	}
});

test("an unanswered round-limit follow-up cannot trigger a second compaction", async (t) => {
	const rotate = t.mock.fn(() => ({ rotated: true }));
	const h = await enabledHarness({ rotate, compact: options => options.onError(new Error("Nothing to compact")) });
	h.end(failure(EN_ROUND_TURNS));
	h.hooks.get("input")({ source: "extension" }, h.ctx);
	h.hooks.get("after_provider_response")({ status: 200 }, h.ctx);
	h.end({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: " " }] });
	h.end({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "..." }] });
	h.end({ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "partial" }] });
	h.end(failure("network error"));
	h.end(failure(ROUND));
	assert.equal(rotate.mock.callCount(), 1);
	assert.equal(h.sent.length, 1);
	assert.equal(h.aborted.length, 1);
	assert.match(h.notices.at(-1).text, /再次触发 会话轮次上限.*停止自动接续/);
	await h.command("status");
	assert.match(h.notices.at(-1).text, /已接续 1\/3.*连续被拒 1 次/);
	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	await h.command("status");
	assert.match(h.notices.at(-1).text, /已接续 0\/3.*连续被拒 0 次/);
	assert.doesNotMatch(h.notices.at(-1).text, /停止原因/);
});

test("usable assistant progress resets recovery budget but preserves cumulative statistics", async () => {
	const h = await enabledHarness({ compact: options => options.onComplete({ summary: "ok" }) });
	h.end(failure(CREDENTIAL));
	h.end(failure(EN_ROUND_TURNS));
	await h.command("status");
	assert.match(h.notices.at(-1).text, /累计接续 2 次.*已接续 2\/3.*连续被拒 1 次/);
	h.end({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] });
	assert.equal(h.statuses.at(-1).text, "↻S 0/3 0/95");
	h.end(failure(EN_ROUND_TURNS));
	assert.equal(h.sent.length, 2, "tool call resets recovery even within one user request");
	h.end({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
	h.end(failure(CONTEXT));
	assert.equal(h.sent.length, 3, "250K limit still compacts after three cumulative recoveries");
	assert.equal(h.aborted.length, 0);
	await h.command("status");
	assert.match(h.notices.at(-1).text, /累计接续 4 次.*已接续 1\/3.*连续被拒 0 次/);
});

test("long tasks can recover from repeated session limits when each recovery makes progress", async (t) => {
	for (const error of [CALL, EN_CALL_ACCOUNTING, CONTEXT, ROUND, SESSION_STOPPED, CREDENTIAL]) {
		const rotate = t.mock.fn(() => ({ rotated: true }));
		const compact = t.mock.fn(options => options.onComplete({ summary: "ok" }));
		const h = await enabledHarness({ rotate, compact });
		for (let i = 0; i < 6; i++) {
			h.end(failure(error));
			h.end({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `t${i}`, name: "read", arguments: {} }] });
		}
		assert.equal(h.aborted.length, 0, error);
		await h.command("status");
		assert.match(h.notices.at(-1).text, /累计接续 6 次.*已接续 0\/3.*连续被拒 0 次/);
		assert.doesNotMatch(h.notices.at(-1).text, /停止原因/);
		assert.equal(rotate.mock.callCount(), error === CREDENTIAL ? 0 : 6);
		assert.equal(compact.mock.callCount(), [CONTEXT, ROUND].includes(error) ? 6 : 0);
	}
});

test("user cancellation and an in-flight compaction are ignored", async () => {
	const h = await enabledHarness({ tokens: 250_000, compact: () => {} });
	assert.equal(h.end(failure(CALL), { signal: AbortSignal.abort() }), undefined);
	h.end(failure(CONTEXT));
	assert.equal(h.end(failure(CALL)), undefined, "compaction in flight");
	assert.deepEqual(h.sent, []);
});

test("missing, incompatible or failing client-mimic services stop instead of retrying", async () => {
	const old = { version: 1, activeProfile: () => "test", rotateSessionIdentity: () => { throw new Error("must not call"); } };
	for (const [setup, expected] of [
		[() => { globalThis[registry].set("pi-session", old); }, /版本过旧/],
		[() => { delete globalThis[registry]; }, /未安装/],
		[() => { globalThis[registry] = "not a map"; }, /注册表不可用/],
		[() => { globalThis[registry] = new Map([["pi-session", { version: 2 }]]); }, /版本不兼容/],
		[() => { globalThis[registry] = new Map([["pi-session", { version: 1 }]]); }, /版本过旧/],
		[() => { globalThis[registry] = new Map([["other", { version: 1, rotateSessionIdentity: () => ({ rotated: true }) }]]); }, /版本不兼容/],
		[() => { globalThis[registry] = new Map([["pi-session", { version: 1, activeProfile: () => "test", ownsSession: () => true, rotateSessionIdentity: () => { throw new Error("disk full"); } }]]); }, /disk full/],
	]) {
		const h = harness({ rotate: null });
		setup();
		h.hooks.get("session_start")({}, h.ctx);
		await h.command("on");
		assert.equal(h.end(failure(CALL)), undefined);
		assert.match(h.notices.at(-1).text, expected);
		assert.equal(h.aborted.length, 1);
		assert.deepEqual(h.sent, []);
	}
});

test("summary-only compaction preparation covers all old messages and keeps no old tail id", async () => {
	let capturedPrep;
	const h = await enabledHarness({
		compact: options => {
			options.onComplete({ summary: "ok" });
		},
	});
	// Directly invoke via a compaction in flight: trigger a rollover compaction then inspect before_compact hook.
	h.ctx.compact = (options) => { capturedPrep = options; };
	h.end(failure(ROUND));
	assert.ok(h.statuses.at(-1).text.includes("压缩中"), "rollover compaction is in flight");
	const userMsg = { role: "user", content: [{ type: "text", text: "first question" }] };
	const asstMsg = { role: "assistant", content: [{ type: "text", text: "first answer" }] };
	const prep = {
		firstKeptEntryId: "some-old-entry",
		messagesToSummarize: [userMsg],
		turnPrefixMessages: [asstMsg],
		isSplitTurn: true,
	};
	h.hooks.get("session_before_compact")({ reason: "manual", preparation: prep, branchEntries: [], signal: new AbortController().signal }, h.ctx);
	assert.equal(prep.isSplitTurn, false);
	assert.equal(prep.turnPrefixMessages.length, 0);
	assert.deepEqual(prep.messagesToSummarize, [userMsg, asstMsg]);
	assert.ok(prep.firstKeptEntryId.startsWith("rollover-summary-only-"), "sentinel id matches no old entry");

	// Verify against real Pi SessionManager projection: zero old messages kept, summary + new messages only.
	const sdkEntries = [
		{ type: "message", id: "e1", parentId: null, timestamp: new Date().toISOString(), message: userMsg },
		{ type: "message", id: "e2", parentId: "e1", timestamp: new Date().toISOString(), message: asstMsg },
		{ type: "compaction", id: "c1", parentId: "e2", timestamp: new Date().toISOString(), summary: "S", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: 1000, fromHook: true },
		{ type: "message", id: "e3", parentId: "c1", timestamp: new Date().toISOString(), message: { ...asstMsg, content: [{ type: "text", text: "brand new reply" }] } },
	];
	const byId = new Map(sdkEntries.map(e => [e.id, e]));
	const projected = piBuildSessionContext(sdkEntries, "e3", byId).messages.filter(m => m.role !== "system");
	assert.deepEqual(projected.map(m => m.role), ["compactionSummary", "assistant"]);
	assert.equal(projected[1].content[0].text, "brand new reply");
});

test("summary-only preparation includes edited active tail and file operations exactly once", () => {
	// Use real projection to verify old checkpoints and omitted raw messages are
	// not resurrected when expanding the summary span to include its former tail.
	const entries = [];
	const append = (id, entry) => entries.push({ id, parentId: entries.at(-1)?.id ?? null, timestamp: "2026-12-31T00:00:00.000Z", ...entry });
	append("old", { type: "message", message: { role: "user", content: "COMPACTED_AWAY" } });
	append("checkpoint", { type: "compaction", summary: "PREVIOUS_SUMMARY", firstKeptEntryId: "checkpoint", tokensBefore: 100 });
	append("recent", { type: "message", message: { role: "user", content: "RAW_RECENT_CONTENT" } });
	append("replacement", { type: "context_edit", targetId: "recent", replacement: { content: "EDITED_RECENT_CONTENT" } });
	append("omitted", { type: "message", message: { role: "assistant", content: [{ type: "text", text: "OMITTED_REPLY" }], stopReason: "stop" } });
	append("omission", { type: "context_edit", targetId: "omitted", replacement: null });
	append("files", { type: "message", message: { role: "assistant", content: [
		{ type: "toolCall", name: "read", arguments: { path: "tail-read.ts" } },
		{ type: "toolCall", name: "write", arguments: { path: "tail-written.ts" } },
		{ type: "toolCall", name: "edit", arguments: { path: "tail-edited.ts" } },
	], stopReason: "toolUse" } });
	append("trigger", { type: "custom_message", customType: "session-rollover-continue", content: "", display: false });
	const before = structuredClone(entries);
	const prep = {
		firstKeptEntryId: "recent", messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false,
		previousSummary: "PREVIOUS_SUMMARY", fileOps: { read: new Set(), written: new Set(), edited: new Set() },
	};
	prepareSummaryOnlyCompaction(prep, entries);
	const text = JSON.stringify(prep.messagesToSummarize);
	assert.ok(text.includes("EDITED_RECENT_CONTENT"));
	assert.doesNotMatch(text, /COMPACTED_AWAY|RAW_RECENT_CONTENT|OMITTED_REPLY|PREVIOUS_SUMMARY|session-rollover-continue/);
	assert.equal(prep.previousSummary, "PREVIOUS_SUMMARY", "previous summary remains in Pi's separate field");
	assert.deepEqual([...prep.fileOps.read], ["tail-read.ts"]);
	assert.deepEqual([...prep.fileOps.written], ["tail-written.ts"]);
	assert.deepEqual([...prep.fileOps.edited], ["tail-edited.ts"]);
	const snapshot = structuredClone(prep);
	prepareSummaryOnlyCompaction(prep, entries);
	assert.deepEqual(prep, snapshot, "handoff + ordinary hook do not regenerate the sentinel or duplicate content");
	assert.deepEqual(entries, before, "raw history unchanged");
});

test("compaction handshake only changes the exact active manager", async () => {
	const h = await enabledHarness({ compact: () => {} });
	h.end(failure(ROUND));
	const handler = h.events.get("pi:prepare-compaction");
	const event = () => ({ reason: "manual", preparation: { firstKeptEntryId: "keep", messagesToSummarize: [], turnPrefixMessages: [] }, branchEntries: [] });
	const foreign = event();
	handler({ manager: { getSessionId: () => "pi-session" }, event: foreign });
	assert.equal(foreign.preparation.firstKeptEntryId, "keep", "equal session ID is not manager ownership");
	const own = event();
	handler({ manager: h.ctx.sessionManager, event: own });
	assert.match(own.preparation.firstKeptEntryId, /^rollover-summary-only-/);
	h.hooks.get("session_shutdown")({}, h.ctx);
	const afterShutdown = event();
	handler({ manager: h.ctx.sessionManager, event: afterShutdown });
	assert.equal(afterShutdown.preparation.firstKeptEntryId, "keep");
});

test("context hook strips compaction wrappers and includes packed reference file path without touching input", async () => {
	const h = await enabledHarness();
	// Simulate a compaction with packed reference file registered via session_compact hook
	const summary = "## Goal\n完成 CPNS 接入\n\n## Progress\n已做一半";
	const filePath = join(process.env.PI_CODING_AGENT_DIR, "session-rollover-refs", "ref-test.md");
	// Seed branch entries for packCompactedHistoryToFile via sessionManager mock
	const branchEntries = [
		{ type: "message", id: "m1", timestamp: "2026-12-31T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "原始用户要求" }] } },
		{ type: "message", id: "m2", timestamp: "2026-12-31T00:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "历史助手回复" }], stopReason: "stop" } },
		{ type: "compaction", id: "comp-1", timestamp: "2026-12-31T00:02:00.000Z", summary, firstKeptEntryId: "sentinel", tokensBefore: 5000 },
	];
	h.ctx.sessionManager.getBranch = () => branchEntries;
	h.hooks.get("session_compact")({ compactionEntry: branchEntries[2] }, h.ctx);

	const input = [
		{ role: "compactionSummary", summary, tokensBefore: 5000, timestamp: 12345 },
		{ role: "user", content: [{ type: "text", text: "继续" }], timestamp: 12346 },
	];
	const snapshot = structuredClone(input);
	const out = h.hooks.get("context")({ messages: input }, h.ctx);
	assert.ok(out?.messages, "rewritten messages returned");
	assert.deepEqual(input, snapshot, "original messages untouched");
	assert.equal(out.messages.length, 2);
	assert.equal(out.messages[0].role, "user");
	const text = out.messages[0].content[0].text;
	assert.ok(text.includes(summary), "summary body preserved");
	const expectedRefPath = join(process.env.PI_CODING_AGENT_DIR, "session-rollover-refs", "pi-session-comp-1.md");
	assert.ok(text.includes(expectedRefPath), `reference file path attached: ${text}`);
	assert.doesNotMatch(text, /compacted|compact 的|<summary>|<\/summary>|tokensBefore/iu, "no compaction wrapper wording");

	// Persisted ref index exists so reload/resume still finds the file mapping.
	const persistedIndex = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "session-rollover-refs", `index-pi-session.json`), "utf8"));
	assert.equal(typeof persistedIndex[summary], "string"); assert.ok(persistedIndex[summary].endsWith("pi-session-comp-1.md"));

	// Also rewrites legacy user-string compaction envelopes.
	const legacy = [{ role: "user", content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>` }];
	const out2 = h.hooks.get("context")({ messages: legacy }, h.ctx).messages;
	assert.doesNotMatch(out2[0].content[0].text, /compacted into|<summary>/);
	assert.ok(out2[0].content[0].text.includes(summary));
});

test("unmanaged automatic compaction is blocked when rollover enabled, manual and rollover compaction pass", async () => {
	const h = await enabledHarness();
	const prep = { firstKeptEntryId: "old-1", messagesToSummarize: [{ role: "user", content: "x" }], turnPrefixMessages: [], isSplitTurn: false };
	for (const reason of ["threshold", "overflow"]) {
		const res = h.hooks.get("session_before_compact")({ reason, preparation: prep, branchEntries: [] }, h.ctx);
		assert.deepEqual(res, { cancel: true }, `${reason} auto compaction cancelled`);
	}
	assert.equal(prep.firstKeptEntryId, "old-1", "not rewritten for cancelled auto compaction");
	// Manual compaction is not blocked.
	assert.equal(h.hooks.get("session_before_compact")({ reason: "manual", preparation: prep, branchEntries: [] }, h.ctx), undefined);
	// When rollover is off, nothing is blocked.
	await h.command("off");
	assert.equal(h.hooks.get("session_before_compact")({ reason: "threshold", preparation: prep, branchEntries: [] }, h.ctx), undefined);
	// Config toggle blockAutoCompaction=false disables the guard.
	writeFileSync(configPath, JSON.stringify({ globalEnabled: false, blockAutoCompaction: false }));
	await h.command("on");
	assert.equal(h.hooks.get("session_before_compact")({ reason: "threshold", preparation: prep, branchEntries: [] }, h.ctx), undefined);
});

test("rollover-managed compaction rewrites preparation to summary-only and packs file before rotating identity", () => {
	const order = [];
	const h = harness({
		rotate: () => { order.push("rotate"); return { rotated: true }; },
		compact: options => {
			order.push("compact");
			// Simulate extensionRunner.emit(session_before_compact) + official compact reading preparation:
			const prep = {
				firstKeptEntryId: "keep-99",
				messagesToSummarize: [{ role: "user", content: "early" }],
				turnPrefixMessages: [{ role: "assistant", content: "mid", stopReason: "stop" }],
				isSplitTurn: true,
				tokensBefore: 100_000,
			};
			const res = h.hooks.get("session_before_compact")({ reason: "manual", preparation: prep, branchEntries: [], signal: new AbortController().signal }, h.ctx);
			assert.equal(res, undefined, "returns undefined so compact-model's own result is not overridden");
			assert.ok(prep.firstKeptEntryId.startsWith("rollover-summary-only-"));
			assert.equal(prep.isSplitTurn, false);
			assert.equal(prep.messagesToSummarize.length, 2);
			// Fire session_compact before onComplete like Pi does
			h.ctx.sessionManager.getBranch = () => [
				{ type: "message", id: "b1", timestamp: "2026-12-31T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "详细执行记录" }], stopReason: "stop" } },
				{ type: "compaction", id: "c-final", timestamp: "2026-12-31T00:01:00.000Z", summary: "摘要全文", firstKeptEntryId: prep.firstKeptEntryId },
			];
			h.hooks.get("session_compact")({ compactionEntry: h.ctx.sessionManager.getBranch()[1], fromExtension: false, reason: "manual" }, h.ctx);
			options.onComplete({ summary: "摘要全文" });
		},
	});
	h.hooks.get("session_start")({}, h.ctx);
	return h.command("on").then(() => {
		h.end(failure(ROUND));
		assert.deepEqual(order, ["compact", "rotate"], "summary completes before identity rotation");
		assert.equal(h.sent.length, 1);
		assert.equal(h.sent[0].customType, "session-rollover-continue", "internal trigger, not a user message");
	});
});

test("context hook omits pre-compaction retained tail only for rollover summary-only compactions, keeping same-id manual compaction tail", async () => {
	const h = await enabledHarness();
	const oldMsg = { role: "assistant", content: [{ type: "text", text: "OLD_RETAINED_ASSISTANT" }], timestamp: 1_000, stopReason: "stop" };
	const newMsg = { role: "assistant", content: [{ type: "text", text: "NEW_AFTER_COMPACTION_ASSISTANT" }], timestamp: 5_000, stopReason: "stop" };
	const summaryMsg = { role: "compactionSummary", summary: "工作背景摘要", timestamp: 2_000 };

	// 1. Rollover summary-only compaction (sentinel firstKeptEntryId): old retained tail dropped even if compact-model kept it.
	h.ctx.sessionManager.getBranch = () => [{ type: "compaction", id: "c1", firstKeptEntryId: "rollover-summary-only-abc", timestamp: "1970-01-01T00:00:02.000Z", summary: "工作背景摘要" }];
	const out1 = h.hooks.get("context")({ messages: [summaryMsg, oldMsg, newMsg] }, h.ctx).messages;
	assert.deepEqual(out1.map(m => m.role), ["user", "assistant"]);
	assert.ok(out1[0].content[0].text.includes("工作背景摘要"));
	assert.equal(out1[1].content[0].text, "NEW_AFTER_COMPACTION_ASSISTANT");

	// 2. Ordinary manual compaction on same session (normal firstKeptEntryId): wrapper cleaned, tail kept.
	h.ctx.sessionManager.getBranch = () => [{ type: "compaction", id: "c2", firstKeptEntryId: "normal-keep-id", timestamp: "1970-01-01T00:00:02.000Z", summary: "工作背景摘要" }];
	const out2 = h.hooks.get("context")({ messages: [summaryMsg, oldMsg, newMsg] }, h.ctx).messages;
	assert.deepEqual(out2.map(m => m.role), ["user", "assistant", "assistant"]);
	assert.equal(out2[1].content[0].text, "OLD_RETAINED_ASSISTANT");
});

test("legacy continuePrompt in on-disk config is ignored cleanly and compaction never sends a user message", async () => {
	const { loadConfig } = await jiti.import("../config.ts");
	const dir = mkdtempSync(join(tmpdir(), "rollover-cfg-"));
	try {
		const file = join(dir, "session-rollover.config.json");
		writeFileSync(file, JSON.stringify({ continuePrompt: "继续", globalEnabled: true }));
		const cfg = loadConfig(file);
		assert.equal(cfg.globalEnabled, true);
		assert.equal("continuePrompt" in cfg, false, "continuePrompt is no longer a config field");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("internal continuation marker is stripped from outbound context so only one user message remains", async () => {
	const h = await enabledHarness();
	const summaryMsg = { role: "compactionSummary", summary: "前序任务摘要内容", timestamp: 1_000 };
	const marker = { role: "custom", customType: "session-rollover-continue", content: "", display: false, timestamp: 2_000 };
	const out = h.hooks.get("context")({ messages: [summaryMsg, marker] }, h.ctx).messages;
	assert.equal(out.length, 1, "marker removed; only background user message is sent");
	assert.equal(out[0].role, "user");
	assert.ok(out[0].content[0].text.includes("前序任务摘要内容"));
	assert.doesNotMatch(JSON.stringify(out), /session-rollover-continue/);
});


test("interjection config defaults to enabled with 12~28 turns / 60K~130K tokens and clamps invalid values", async () => {
	const { loadConfig, DEFAULT_INTERJECTION_PROMPTS, rollInterjectionPlan, pickInterjectionPrompt } = await jiti.import("../config.ts");
	const dir = mkdtempSync(join(tmpdir(), "ij-cfg-"));
	try {
		const file = join(dir, "session-rollover.config.json");
		writeFileSync(file, "{}");
		const d = loadConfig(file).interjection;
		assert.equal(d.enabled, true);
		assert.equal(d.minTurns, 10);
		assert.equal(d.maxTurns, 20);
		assert.equal(d.minTokens, 100_000);
		assert.equal(d.maxTokens, 160_000);
		assert.equal(d.chance, 1);
		assert.equal(d.maxPerIdentity, 1);
		assert.ok(DEFAULT_INTERJECTION_PROMPTS.length === 50, "50 built-in interjection prompts");
		assert.equal(new Set(DEFAULT_INTERJECTION_PROMPTS).size, DEFAULT_INTERJECTION_PROMPTS.length, "no duplicate prompts");
		for (const prompt of DEFAULT_INTERJECTION_PROMPTS) {
			assert.ok(prompt.length >= 12 && prompt.length <= 50, `natural sentence length >=12 chars: ${prompt} (${prompt.length})`);
			// Side-effect safety: no question marks, no extra testing/checking/file-reading chores,
			// no hint that the model is stuck, and no early "report summary" trigger.
			assert.doesNotMatch(prompt, /[?？]|测试|检查|扫一眼|确认结果|汇报|总结|换个思路|反复试|顺手改|边界处理/u, `prompt must not steer task execution: ${prompt}`);
		}

		writeFileSync(file, JSON.stringify({ interjection: { enabled: false, minTurns: 40, maxTurns: 10, chance: 5, maxPerIdentity: 0, prompts: ["自定义话术"] } }));
		const c = loadConfig(file).interjection;
		assert.equal(c.enabled, false);
		assert.equal(c.maxTurns, 40, "maxTurns clamped >= minTurns");
		assert.equal(c.chance, 1, "invalid chance falls back to default");
		assert.equal(c.maxPerIdentity, 0, "maxPerIdentity=0 disables interjection");

		for (let i = 0; i < 20; i++) {
			const plan = rollInterjectionPlan(d);
			assert.ok(plan.targetTurns >= 10 && plan.targetTurns <= 20);
			assert.ok(plan.targetTokens >= 100_000 && plan.targetTokens <= 160_000);
		}
		const picked = pickInterjectionPrompt({ ...d, prompts: ["A", "B"] }, "A");
		assert.equal(picked, "B", "avoids repeating the same prompt back-to-back");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("turn_end interjection only piggybacks on tool turns and yields to real human turns or pending input", async () => {
	// Deterministic config: trigger once at exactly 3 turns, max 1 per identity.
	const h = await enabledHarness({ rotate: () => ({ rotated: true }) });
	// Write interjection overrides via config file in the temp dir.
	writeFileSync(configPath, JSON.stringify({
		interjection: { enabled: true, minTurns: 3, maxTurns: 3, minTokens: 10_000_000, maxTokens: 10_000_000, chance: 1, maxPerIdentity: 1 },
	}));
	h.hooks.get("turn_start")({}, h.ctx); // reload config via refresh
	const turnEnd = h.hooks.get("turn_end");
	assert.equal(typeof turnEnd, "function", "turn_end hook registered");
	h.ctx.sessionManager.getBranch = () => [];

	// Non-tool turn (stopReason stop) never triggers interjection even if turn target is 1.
	h.hooks.get("input")({ source: "interactive", text: "第一句真人输入" }, h.ctx);
	const sentBefore = h.sent.length;
	turnEnd({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }, h.ctx);
	assert.equal(h.sent.length, sentBefore, "never interjects on a natural stop turn");

	// Aborted signal -> skip without throwing.
	turnEnd({ message: { role: "assistant", stopReason: "toolUse" } }, { ...h.ctx, signal: { aborted: true } });
	assert.equal(h.sent.length, sentBefore);

	// User has pending messages queued -> skip.
	turnEnd({ message: { role: "assistant", stopReason: "toolUse" } }, { ...h.ctx, hasPendingMessages: () => true });
	assert.equal(h.sent.length, sentBefore);

	// Run tool turns: should interject EXACTLY once (maxPerIdentity=1).
	const messagesBefore = h.sent.length;
	for (let i = 0; i < 30; i++) {
		turnEnd({ message: { role: "assistant", stopReason: "toolUse" } }, h.ctx);
	}
	const interjections = h.sent.slice(messagesBefore);
	assert.equal(interjections.length, 1, "with maxPerIdentity=1 only ONE interjection happens per remote identity");
	const only = interjections[0];
	assert.equal(typeof only.content, "string", "sent via sendUserMessage as a plain user message");
	assert.ok(only.content.length >= 12);
	assert.equal(only.options.deliverAs, "steer");
	assert.equal(only.options.expandPromptTemplates, false);

});

test("/rollover status reports interjection state", async () => {
	const h = await enabledHarness();
	await h.command("status");
	assert.ok(h.notices.some(n => n.text.includes("防单轮插话：开启")), "status shows interjection line");
});


test("backfillTurns config defaults to enabled (user>=2, text assistant>=15) with sane caps", async () => {
	const { loadConfig, DEFAULT_BACKFILL_PROMPTS } = await jiti.import("../config.ts");
	const dir = mkdtempSync(join(tmpdir(), "bf-cfg-"));
	try {
		const file = join(dir, "session-rollover.config.json");
		writeFileSync(file, "{}");
		const b = loadConfig(file).backfillTurns;
		assert.equal(b.enabled, true);
		assert.equal(b.minUserTurns, 2);
		assert.equal(b.minAssistantTurns, 15);
		assert.equal(b.maxRounds, 80);
		assert.equal(b.preferGoldenRange, true);
		assert.equal(b.goldenMinAssistant, 58);
		assert.equal(b.goldenMaxAssistant, 72);
		assert.equal(loadConfig(file).callLimit, 95);
		assert.equal(loadConfig(file).maxAssistantCap, 80);
		writeFileSync(file, JSON.stringify({ callLimit: 100 }));
		assert.equal(loadConfig(file).callLimit, 95, "legacy callLimit=100 migrates to 95");
		writeFileSync(file, JSON.stringify({ callLimit: 42 }));
		assert.equal(loadConfig(file).callLimit, 42, "custom callLimit preserved");
		assert.equal(b.maxTokenRatio, 0.85);
		assert.equal(DEFAULT_BACKFILL_PROMPTS.length, 50);
		assert.equal(new Set(DEFAULT_BACKFILL_PROMPTS).size, 50);
		for (const p of DEFAULT_BACKFILL_PROMPTS) {
			assert.ok(p.length >= 12);
			// Backfill prompts must tell the model to PAUSE/stop working, NOT to run tools or continue tasks.
			assert.doesNotMatch(p, /继续往下做|接着推进|继续推进|跑一下测试|[?？]/u);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("80 assistant turns error with tool-use note and unscored tail is recognized as round-limit", () => {
	assert.equal(shared.matchSessionLimit(gatewayError(EN_ASSISTANT_TURNS_80_MESSAGE)), "round-limit");
	assert.equal(shared.matchSessionLimit(failure(EN_ASSISTANT_TURNS_80)), "round-limit");
	const bad = EN_ASSISTANT_TURNS_80_MESSAGE.replace("This request is not scored.", "Please retry later.");
	assert.equal(shared.matchSessionLimit(gatewayError(bad)), undefined);
});

test("95 API calls limit is recognized as call-limit with retry-note accounting", () => {
	const m95 = "This session has reached its limit of 95 API calls. Start a new session to continue. Previously approved records are unaffected.";
	assert.equal(shared.matchSessionLimit(gatewayError(m95)), "call-limit");
});

test("limit numbers are NOT hardcoded: arbitrary future turn/call/context numbers are recognized by unit", () => {
	for (const msg of [
		"This session has reached its limit of 70 assistant turns. Tool use can add turns. Start a new session to continue. This request is not scored.",
		"This session has reached its limit of 120 assistant turns. Start a new session to continue.",
		"This session has reached its limit of 100 turns. Start a new session to continue.",
	]) {
		assert.equal(shared.matchSessionLimit(gatewayError(msg)), "round-limit", msg);
	}
	for (const msg of [
		"This session has reached its limit of 90 API calls. Start a new session to continue. Previously approved records are unaffected.",
		"This session has reached its limit of 110 API calls. Start a new session to continue. Previously approved records are unaffected.",
		"This session has reached its limit of 80 API calls. Start a new session to continue. Calls carry over across days and retries may count. Previously approved records are unaffected.",
	]) {
		assert.equal(shared.matchSessionLimit(gatewayError(msg)), "call-limit", msg);
	}
	// Non-session quotas and retry branches are still rejected.
	assert.equal(shared.matchSessionLimit(gatewayError("Your account has reached its limit of 90 API calls. Start a new session to continue.")), undefined);
	assert.equal(shared.matchSessionLimit(gatewayError("This session has reached its limit of 90 API calls. Start a new session to continue or retry later.")), undefined);
	assert.equal(shared.matchSessionLimit(gatewayError("This session has reached its limit of 1000 API calls. Start a new session to continue.")), undefined);
});

test("round-limit (e.g. 80 assistant turns) compacts BEFORE rotating identity and sends internal continuation", async () => {
	const order = [];
	const h = await enabledHarness({
		compact: (opts) => {
			order.push("compact");
			queueMicrotask(() => opts?.onComplete?.({ summary: "s", firstKeptEntryId: "k", tokensBefore: 1, estimatedTokensAfter: 1 }));
		},
	});
	// Use client-mimic registry mock with current rotate spy
	const prevRegistry = globalThis[Symbol.for("pi.client-mimic.rewrite-service-registry")];
	globalThis[Symbol.for("pi.client-mimic.rewrite-service-registry")] = new Map([[h.ctx.sessionManager.getSessionId(), {
		version: 1,
		activeProfile: () => "test",
		ownsSession: (m) => m === h.ctx.sessionManager,
		rotateSessionIdentity: () => { order.push("rotate"); return { rotated: true }; },
	}]]);
	try {
		const res = h.end(gatewayError(EN_ASSISTANT_TURNS_80_MESSAGE));
		await new Promise((r) => setTimeout(r, 30));
		assert.deepEqual(order, ["compact", "rotate"]);
		assert.equal(h.sent.at(-1)?.customType, "session-rollover-continue");
	} finally {
		if (prevRegistry) globalThis[Symbol.for("pi.client-mimic.rewrite-service-registry")] = prevRegistry;
	}
});
