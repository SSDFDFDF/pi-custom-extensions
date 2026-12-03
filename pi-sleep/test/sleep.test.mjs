import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const createExtension = await jiti.import("../index.ts", { default: true });
const START = 1_800_000_000_000;

function harness(t, { entries = [], sessionId = "session-1", mode = "rpc", hasUI = true } = {}) {
	const handlers = {};
	const messages = [];
	const notices = [];
	const statuses = [];
	let tool;
	let command;
	let idle = true;
	let branch = entries;
	const ctx = {
		mode, hasUI,
		isIdle: () => idle,
		sessionManager: { getSessionId: () => sessionId, getBranch: () => branch },
		ui: {
			notify: (text) => notices.push(text),
			setStatus: (_key, text) => statuses.push(text),
		},
	};
	createExtension({
		on: (name, fn) => { handlers[name] = fn; },
		registerTool: (definition) => { tool = definition; },
		registerCommand: (name, definition) => { assert.equal(name, "sleep"); command = definition; },
		appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
		sendMessage: (message, options) => messages.push({ message, options }),
	});
	t.after(() => handlers.session_shutdown({ reason: "quit" }, ctx));
	return {
		ctx, handlers, messages, notices, statuses, entries,
		tool: () => tool,
		start: (reason = "startup") => handlers.session_start({ reason }, ctx),
		sleep: (seconds = 10, message, signal) => tool.execute("sleep-call", { seconds, message }, signal, undefined, ctx),
		command: (args) => command.handler(args, ctx),
		setIdle: (value) => { idle = value; },
		setBranch: (value) => { branch = value; },
	};
}

function clock(t) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
	return (ms) => t.mock.timers.tick(ms);
}

function saved(seconds = 10, overrides = {}) {
	return { type: "custom", customType: "sleep-state", data: { version: 1, sleep: {
		id: "old-call", sessionId: "session-1", seconds, startedAt: START,
		wakeAt: START + seconds * 1_000, message: "检查构建", ...overrides,
	} } };
}

test("sleep ends the tool batch immediately and wakes exactly once after the deadline", async (t) => {
	const tick = clock(t);
	const h = harness(t);
	h.start();
	h.setIdle(false);
	const result = await h.sleep(60, "检查构建");
	assert.equal(result.terminate, true);
	assert.equal(Date.now(), START, "tool does not block for the requested time");
	assert.equal(h.tool().exposure, "model-only");
	h.setIdle(true);
	tick(59_999);
	assert.equal(h.messages.length, 0);
	tick(1);
	assert.equal(h.messages.length, 1);
	assert.equal(h.messages[0].message.customType, "sleep-wake");
	assert.match(h.messages[0].message.content, /检查构建/);
	assert.deepEqual(h.messages[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(h.entries.at(-1).data.sleep, null);
	assert.equal(h.statuses.at(-1), undefined);
	tick(60_000);
	assert.equal(h.messages.length, 1);
});

test("an expired timer waits for settlement and stays cancellable while busy", async (t) => {
	const tick = clock(t);
	const h = harness(t);
	h.start();
	h.setIdle(false);
	await h.sleep(0.001);
	tick(1);
	assert.equal(h.messages.length, 0);
	h.setIdle(true);
	h.handlers.agent_settled({ aborted: false }, h.ctx);
	assert.equal(h.messages.length, 1);
	h.handlers.agent_settled({ aborted: false }, h.ctx);
	assert.equal(h.messages.length, 1);

	await h.sleep(1);
	h.setIdle(false);
	tick(1_000);
	await h.command("cancel");
	h.setIdle(true);
	h.handlers.agent_settled({ aborted: false }, h.ctx);
	assert.equal(h.messages.length, 1, "cancelled wake was never queued");
});

test("status is read-only; wake dispatches early; cancel and stop prevent waking", async (t) => {
	const tick = clock(t);
	const h = harness(t);
	h.start();
	await h.sleep(20);
	tick(5_000);
	await h.command("status");
	assert.match(h.notices.at(-1), /15 秒后/);
	assert.equal(h.messages.length, 0);
	await h.command("wake");
	assert.equal(h.messages.length, 1);
	assert.equal(h.messages[0].message.details.early, true);
	tick(60_000);
	assert.equal(h.messages.length, 1);
	for (const action of ["cancel", "stop"]) {
		await h.sleep(1);
		await h.command(action);
		tick(1_000);
		assert.equal(h.messages.length, 1);
	}
});

for (const [name, event, payload] of [
	["user input", "input", { source: "interactive" }],
	["RPC input", "input", { source: "rpc" }],
	["queued user run", "before_agent_start", { messageType: "user" }],
	["another extension's run", "before_agent_start", { messageType: "custom", message: { customType: "loop-tick" } }],
	["abort", "agent_settled", { aborted: true }],
	["tree navigation", "session_tree", {}],
]) {
	test(`${name} cancels sleep without a later surprise wake`, async (t) => {
		const tick = clock(t);
		const h = harness(t);
		h.start();
		await h.sleep();
		h.handlers[event](payload, h.ctx);
		tick(20_000);
		assert.equal(h.messages.length, 0);
		assert.equal(h.entries.at(-1).data.sleep, null);
	});
}

test("reload restores the original deadline, including an overdue sleep", async (t) => {
	const tick = clock(t);
	const h = harness(t);
	h.start();
	await h.sleep();
	tick(4_000);
	h.handlers.session_shutdown({ reason: "reload" }, h.ctx);
	tick(1_000);
	const replacement = harness(t, { entries: h.entries });
	replacement.start("reload");
	tick(4_999);
	assert.equal(replacement.messages.length, 0);
	tick(1);
	assert.equal(replacement.messages.length, 1);
	assert.equal(h.messages.length, 0, "old extension instance cannot wake");

	const afterWake = harness(t, { entries: h.entries });
	afterWake.start("reload");
	tick(100_000);
	assert.equal(afterWake.messages.length, 0, "consumed sleeps never replay");

	const overdue = harness(t, { entries: [saved()] });
	overdue.start("resume");
	tick(0);
	assert.equal(overdue.messages.length, 1, "resuming past the deadline wakes once");
});

test("forks and inactive branches cannot inherit a timer", (t) => {
	const tick = clock(t);
	const fork = harness(t, { entries: [saved()], sessionId: "fork-session" });
	fork.start("fork");
	const otherBranch = harness(t, { entries: [saved()] });
	otherBranch.setBranch([]);
	otherBranch.start();
	tick(20_000);
	assert.equal(fork.messages.length, 0);
	assert.equal(otherBranch.messages.length, 0);
});

test("malformed or cleared persisted state never revives an older timer", (t) => {
	const tick = clock(t);
	for (const data of [null, { version: 1, sleep: null }, { version: 2, sleep: saved().data.sleep }, saved(10, { wakeAt: Infinity }).data, saved(10, { seconds: "10" }).data]) {
		const h = harness(t, { entries: [saved(), { type: "custom", customType: "sleep-state", data }] });
		h.start();
		tick(20_000);
		assert.equal(h.messages.length, 0);
	}
});

test("long waits survive Node timer overflow and a backward clock change", async (t) => {
	const tick = clock(t);
	const h = harness(t, { hasUI: false });
	h.start();
	const seconds = 30 * 24 * 60 * 60;
	await h.sleep(seconds);
	tick(1_000);
	assert.equal(h.messages.length, 0, "30 days is not converted into a 1ms timeout");
	t.mock.timers.setTime(START - 5_000);
	tick(60 * 60 * 1_000);
	assert.equal(h.messages.length, 0);
	t.mock.timers.setTime(START + seconds * 1_000);
	tick(60 * 60 * 1_000);
	assert.equal(h.messages.length, 1);
	assert.equal(h.statuses.length, 0);
});

test("invalid arguments, pre-abort, and ephemeral modes create no timers", async (t) => {
	const tick = clock(t);
	const h = harness(t);
	h.start();
	for (const seconds of [0, -1, NaN, Infinity, 31_536_001, "10"]) {
		await assert.rejects(h.sleep(seconds), /seconds must/);
	}
	await assert.rejects(h.sleep(1, "x".repeat(4_001)), /message must/);
	await assert.rejects(h.sleep(1, undefined, AbortSignal.abort()), { name: "AbortError" });
	for (const mode of ["print", "json"]) {
		const ephemeral = harness(t, { mode });
		ephemeral.start();
		await assert.rejects(ephemeral.sleep(), /running TUI\/RPC/);
		assert.equal(ephemeral.entries.length, 0);
	}
	tick(100_000);
	assert.equal(h.messages.length, 0);
	assert.equal(h.entries.length, 0);
});

test("mixed tool batches fail without scheduling; a lone sleep call succeeds", async (t) => {
	clock(t);
	const call = { type: "toolCall", name: "sleep", id: "sleep-call", arguments: { seconds: 1 } };
	const entry = { type: "message", message: { role: "assistant", content: [call, { type: "toolCall", name: "bash", id: "other" }] } };
	const h = harness(t, { entries: [entry] });
	h.start();
	await assert.rejects(h.sleep(1), /only tool call/);
	assert.equal(h.entries.length, 1);
	entry.message.content = [call];
	assert.equal((await h.sleep(1)).terminate, true);
});
