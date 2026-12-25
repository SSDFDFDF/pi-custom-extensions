import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";
import { CALL, CONTEXT, PROVIDER } from "./_errors.mjs";

const jiti = createJiti(import.meta.url);
const shared = await jiti.import("../../shared/session-limit.ts");
const { default: rollover } = await jiti.import("../index.ts");
const failure = (errorMessage, patch = {}) => ({ role: "assistant", provider: PROVIDER, stopReason: "error", errorMessage, ...patch });

test("recognize only the two exact jcpx-tmp 400 messages, including the UI Error: prefix", () => {
	assert.equal(shared.matchSessionLimit(failure(CALL)), "call-limit");
	assert.equal(shared.matchSessionLimit(failure(`Error: ${CONTEXT}`)), "context-limit");
	assert.equal(shared.matchSessionLimit(failure(CONTEXT.replace('{"code"', '{\n  "code"'))), "context-limit");
});

test("recognize the body even when another extension already appended a retry hint", () => {
	const tagged = `${CALL}\n\n[kun-retry-nl] provider returned error; treating no-limit mode (any error) as retryable.`;
	assert.equal(shared.matchSessionLimit(failure(tagged)), "call-limit");
	assert.equal(shared.matchSessionLimit(failure(`${CONTEXT}\n\n{"code":"server_error"}`)), "context-limit");
});

test("reject other limits, quoted fragments, incorrect status or type, malformed JSON, and non-errors", () => {
	for (const error of [
		CALL.replace("100", "1000"), CONTEXT.replace("250K", "250M"), CALL.replace("请新开", "请稍后重试或新开"),
		CONTEXT.replace("400", "429"), CALL.replace("400", "500"), CALL.replace(PROVIDER, "other"),
		CALL.replace('"message"', '"detail"'), CALL.replace('"code"', '"other"'),
		CALL.replace('"type":"invalid_request_error"', '"type":"server_error"'),
		CALL.replace('"code":"invalid_request_error"', '"code":"server_error"'),
		CALL.slice(0, -1), CALL.replace("}", ""), `Quoted: ${CALL}`,
		`${PROVIDER} API error (400): null`, `${PROVIDER} API error (400): {"code":"invalid_request_error"`,
		undefined, null, 42,
	]) assert.equal(shared.matchSessionLimit(failure(error)), undefined, String(error));
	for (const patch of [{ role: "user" }, { stopReason: "aborted" }, { stopReason: "stop" }, { provider: "other" }, { provider: undefined }]) {
		assert.equal(shared.matchSessionLimit(failure(CALL, patch)), undefined);
	}
});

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

function harness({ rotate = { rotated: true }, tokens = 10_000, compact } = {}) {
	const hooks = new Map();
	const toggles = [];
	const notices = [];
	const sent = [];
	let command;
	const manager = {};
	const ctx = {
		sessionManager: { getSessionId: () => "pi-session" },
		hasUI: true,
		ui: { notify: (text, level) => notices.push({ text, level }) },
		getContextUsage: () => ({ tokens, contextWindow: 272_000, percent: 1 }),
		abort() {},
		compact,
	};
	rollover({
		on: (name, handler) => hooks.set(name, handler),
		events: { emit: (_, data) => toggles.push(data) },
		registerCommand: (name, options) => { assert.equal(name, "rollover"); command = options.handler; },
		sendUserMessage: (content, options) => sent.push({ content, options }),
	});
	if (rotate) {
		globalThis[Symbol.for("pi.client-mimic.rewrite-service-registry")] = new Map([["pi-session", {
			version: 1,
			rotateSessionIdentity: () => rotate,
		}]]);
	}
	return {
		hooks, toggles, notices, sent, ctx,
		command: (args) => command(args, ctx),
		end: (message, patch = {}) => hooks.get("message_end")({ message }, { ...ctx, ...patch }),
	};
}

test("off by default: no rotation, no rewrite, no compaction, no toggle noise", async () => {
	const h = harness();
	h.hooks.get("session_start")({}, h.ctx);
	for (const arg of ["", "status", "off", "unknown"]) await h.command(arg);
	assert.deepEqual(h.toggles, []);
	let compacted = 0;
	const result = h.end(failure(CALL), { compact: () => { compacted++; } });
	assert.equal(result, undefined);
	assert.equal(compacted, 0);
	assert.deepEqual(h.sent, []);
});

test("call limit below thresholds: rotate, then one native retry with the original error kept", async () => {
	const h = harness({ tokens: 30_000 });
	h.hooks.get("session_start")({}, h.ctx);
	await h.command("on");
	const message = failure(CALL);
	const result = h.end(message);
	assert.equal(result.message.errorMessage.startsWith(CALL), true);
	assert.ok(result.message.errorMessage.includes(shared.RETRYABLE_HINT));
	assert.equal(shared.isSessionLimitMarked(message), true, "original object marked for Pi's in-place copy");
	assert.equal(shared.isSessionLimitMarked(result.message), true);
	assert.deepEqual(h.sent, []);
	assert.match(h.notices.at(-1).text, /远端会话已更换/);
	assert.match(h.notices.at(-1).text, /成功调用 0 次/);
});

test("rotation happens before compaction, and compaction is followed by one continuation", async () => {
	const order = [];
	const h = harness({
		tokens: 250_138,
		rotate: { rotated: true, order },
		compact: (options) => { order.push("compact"); options.onComplete({ summary: "s" }); },
	});
	globalThis[Symbol.for("pi.client-mimic.rewrite-service-registry")].get("pi-session").rotateSessionIdentity = () => {
		order.push("rotate");
		return { rotated: true };
	};
	h.hooks.get("session_start")({}, h.ctx);
	await h.command("on");
	assert.equal(h.end(failure(CONTEXT)), undefined);
	assert.deepEqual(order, ["rotate", "compact"]);
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0].options.deliverAs, "followUp");
	assert.equal(h.sent[0].options.expandPromptTemplates, false);
	assert.match(h.notices.at(-1).text, /压缩完成/);
});

test("a rejected rotation, a failed compaction and an exhausted budget all stop without retrying", async () => {
	const rejected = harness({ rotate: { rotated: false, reason: "lock timeout" } });
	rejected.hooks.get("session_start")({}, rejected.ctx);
	await rejected.command("on");
	assert.equal(rejected.end(failure(CALL)), undefined);
	assert.match(rejected.notices.at(-1).text, /lock timeout/);
	assert.equal(rejected.notices.at(-1).level, "error");
	assert.deepEqual(rejected.sent, []);

	const failed = harness({ tokens: 250_000, compact: (options) => options.onError(new Error("Compaction cancelled")) });
	failed.hooks.get("session_start")({}, failed.ctx);
	await failed.command("on");
	failed.end(failure(CONTEXT));
	assert.deepEqual(failed.sent, []);
	assert.match(failed.notices.at(-1).text, /Compaction cancelled/);

	const exhausted = harness();
	exhausted.hooks.get("session_start")({}, exhausted.ctx);
	await exhausted.command("on");
	for (let i = 0; i < 3; i++) assert.ok(exhausted.end(failure(CALL)).message);
	assert.equal(exhausted.end(failure(CALL)), undefined);
	assert.match(exhausted.notices.at(-1).text, /停止自动接续/);
});

test("a new user request resets the budget; extension-sent continuations do not", async () => {
	const h = harness();
	h.hooks.get("session_start")({}, h.ctx);
	await h.command("on");
	for (let i = 0; i < 3; i++) h.end(failure(CALL));
	assert.equal(h.end(failure(CALL)), undefined);
	h.hooks.get("input")({ source: "extension" }, h.ctx);
	assert.equal(h.end(failure(CALL)), undefined, "continuation must not bypass the budget");
	h.hooks.get("input")({ source: "interactive" }, h.ctx);
	assert.ok(h.end(failure(CALL)).message);
});

test("user cancellation and an in-flight compaction are ignored", async () => {
	const h = harness({ tokens: 250_000, compact: () => {} });
	h.hooks.get("session_start")({}, h.ctx);
	await h.command("on");
	assert.equal(h.end(failure(CALL), { signal: AbortSignal.abort() }), undefined);
	h.end(failure(CONTEXT));
	assert.equal(h.end(failure(CALL)), undefined, "compaction in flight");
	assert.deepEqual(h.sent, []);
});

test("missing, incompatible or failing client-mimic services stop instead of retrying", async () => {
	const registry = Symbol.for("pi.client-mimic.rewrite-service-registry");
	for (const [setup, expected] of [
		[() => { delete globalThis[registry]; }, /未安装/],
		[() => { globalThis[registry] = "not a map"; }, /注册表不可用/],
		[() => { globalThis[registry] = new Map([["pi-session", { version: 2 }]]); }, /版本不兼容/],
		[() => { globalThis[registry] = new Map([["pi-session", { version: 1 }]]); }, /版本过旧/],
		[() => { globalThis[registry] = new Map([["other", { version: 1, rotateSessionIdentity: () => ({ rotated: true }) }]]); }, /版本不兼容/],
		[() => { globalThis[registry] = new Map([["pi-session", { version: 1, rotateSessionIdentity: () => { throw new Error("disk full"); } }]]); }, /disk full/],
	]) {
		const h = harness({ rotate: null });
		setup();
		h.hooks.get("session_start")({}, h.ctx);
		await h.command("on");
		assert.equal(h.end(failure(CALL)), undefined);
		assert.match(h.notices.at(-1).text, expected);
		assert.deepEqual(h.sent, []);
	}
	delete globalThis[registry];
});
