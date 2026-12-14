import assert from "node:assert/strict";
import { mock, test } from "node:test";
import createLoopExtension from "../index.ts";

/** Minimal ExtensionAPI / ExtensionContext stub for the loop extension. */
function createHarness(sessionId = "test-session") {
	const messages = [];
	const entries = [];
	const notices = [];
	const statuses = [];
	const confirmations = [];
	const handlers = {};
	let command;
	let tool;
	let idle = true;
	let confirm = async () => true;

	const pi = {
		registerCommand(name, options) {
			assert.equal(name, "loop");
			command = options;
		},
		registerTool(options) {
			assert.equal(options.name, "loop");
			tool = options;
		},
		registerMessageRenderer() {},
		on(event, handler) {
			handlers[event] = handler;
		},
		sendMessage(message, options) {
			messages.push({ message, options });
		},
		appendEntry(customType, data) {
			entries.push({ customType, data });
		},
	};

	const ctx = {
		hasUI: true,
		isIdle: () => idle,
		ui: {
			confirm: (title, message, options) => {
				confirmations.push({ title, message, options });
				return confirm(title, message, options);
			},
			notify: (text, level) => notices.push({ text, level }),
			setStatus: (key, text) => statuses.push({ key, text }),
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => `/sessions/${sessionId}.jsonl`,
			getEntries: () => entries.map(toSessionEntry),
		},
	};

	createLoopExtension(pi);

	return {
		command: () => command,
		tool: () => tool,
		execute: (params, signal) => tool.execute("test-loop", params, signal, undefined, ctx),
		setConfirm: (handler) => { confirm = handler; },
		confirmations,
		handlers,
		messages,
		entries,
		notices,
		statuses,
		ctx,
		setIdle: (value) => {
			idle = value;
		},
	};
}

function toSessionEntry({ customType, data }) {
	return { type: "custom", customType, data };
}

function lastStatus(harness) {
	return harness.statuses.at(-1)?.text;
}

/** Wall-clock `HH:MM:SS` of an epoch timestamp, for `at` expressions in tests. */
function clockTime(ts) {
	const date = new Date(ts);
	const pad = (value) => String(value).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function mockWebLiveness(t) {
	const key = Symbol.for("@agegr/pi-web/session-liveness/v1");
	const previous = globalThis[key];
	const providers = new Set();
	globalThis[key] = {
		version: 1,
		register(provider) {
			providers.add(provider);
			return () => providers.delete(provider);
		},
	};
	t.after(() => {
		if (previous === undefined) delete globalThis[key];
		else globalThis[key] = previous;
	});
	return providers;
}

test("Pi Web keeps 15m and 20m tasks alive independently across its 10m idle check", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	const providers = mockWebLiveness(t);
	const a = createHarness("a");
	const b = createHarness("b");
	assert.equal(providers.size, 0, "no registration in the factory");
	await a.handlers.session_start({ reason: "startup" }, a.ctx);
	await b.handlers.session_start({ reason: "startup" }, b.ctx);
	const [first, second] = providers;
	assert.equal(first.name, "pi-loop");
	assert.equal(first.sessionId, "a");
	assert.equal(first.sessionFile, a.ctx.sessionManager.getSessionFile());
	assert.equal(second.sessionId, "b");
	assert.equal(first.isActive(), false);
	await a.command().handler("15m x2 巡检", a.ctx);
	assert.equal(second.isActive(), false);
	await b.execute({ action: "add", command: "in 20m 提醒" });

	const minute = 60_000;
	t.mock.timers.tick(10 * minute);
	assert.equal(first.isActive(), true);
	assert.equal(second.isActive(), true);
	assert.equal(a.messages.length + b.messages.length, 0);
	t.mock.timers.tick(5 * minute);
	assert.equal(a.messages.length, 1);
	assert.equal(first.isActive(), true);
	b.setIdle(false);
	t.mock.timers.tick(5 * minute);
	assert.equal(second.isActive(), true, "busy one-shot still needs its retry");
	b.setIdle(true);
	t.mock.timers.tick(30_000);
	assert.equal(b.messages.length, 1);
	assert.equal(second.isActive(), false);
	assert.equal(first.isActive(), true);
	t.mock.timers.tick(10 * minute - 30_000);
	assert.equal(a.messages.length, 2);
	assert.equal(first.isActive(), false, "count limit reached");
});

test("Pi Web follows pause, resume, replacement and cancellation without accumulating providers", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	const providers = mockWebLiveness(t);
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	const [provider] = providers;
	await h.command().handler("20m 巡检", h.ctx);
	assert.equal(provider.isActive(), true);
	await h.execute({ action: "pause" });
	assert.equal(provider.isActive(), false);
	await h.command().handler("resume", h.ctx);
	assert.equal(provider.isActive(), true);
	await h.execute({ action: "update", command: "in 2h 复查" });
	assert.equal(provider.isActive(), true);
	await h.execute({ action: "cancel" });
	assert.equal(provider.isActive(), false);
	assert.deepEqual([...providers], [provider]);
});

test("Pi Web releases stale providers on reload, session replacement and shutdown", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	const providers = mockWebLiveness(t);
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	await h.command().handler("20m 巡检", h.ctx);
	await h.handlers.session_shutdown({ reason: "reload" }, h.ctx);
	assert.equal(providers.size, 0);
	await h.handlers.session_start({ reason: "reload" }, h.ctx);
	assert.equal([...providers][0].isActive(), true);
	const other = createHarness("other").ctx;
	await h.handlers.session_start({ reason: "new" }, other);
	assert.equal(providers.size, 1);
	const [current] = providers;
	assert.equal(current.sessionId, "other");
	assert.equal(current.isActive(), false);
	await h.handlers.session_shutdown({ reason: "quit" }, other);
	assert.equal(providers.size, 0);
});

test("a failed Pi Web registration warns without interrupting reload or the timer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	mockWebLiveness(t);
	globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")].register = () => {
		throw new Error("registration unavailable");
	};
	const h = createHarness();
	h.entries.push({ customType: "loop-state", data: { active: true, intervalMs: 20 * 60_000, ticks: 2 } });
	await h.handlers.session_start({ reason: "reload" }, h.ctx);
	assert.ok(h.notices.some(({ level, text }) => level === "warning" && text.includes("保活注册失败")));
	t.mock.timers.tick(20 * 60_000);
	assert.equal(h.messages.length, 1);
	assert.equal(h.messages[0].message.details.tick, 3);
	await h.handlers.session_shutdown({ reason: "quit" }, h.ctx);
});

test("registers the /loop command", () => {
	const harness = createHarness();
	assert.ok(harness.command());
	assert.match(harness.command().description, /\/loop/);
	assert.deepEqual(
		harness.command().getArgumentCompletions("st"),
		[
			{ value: "stop", label: "stop", description: "停止当前循环" },
			{ value: "status", label: "status", description: "查看当前循环" },
		],
	);
});

test("ticks on schedule, reports, and stops at the count limit", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("10s x2 汇报进度", harness.ctx);

	assert.equal(harness.messages.length, 0, "no tick before the first interval");
	assert.match(lastStatus(harness), /⏱ 10s → #1\/2/);

	mock.timers.tick(10_000);
	assert.equal(harness.messages.length, 1);
	const first = harness.messages[0];
	assert.equal(first.message.customType, "loop-tick");
	assert.equal(first.options.deliverAs, "followUp");
	assert.equal(first.options.triggerTurn, true);
	assert.equal(first.message.details.tick, 1);
	assert.match(first.message.content, /定时循环 #1\/2 · 间隔 10s/);
	assert.match(first.message.content, /汇报进度/);

	mock.timers.tick(10_000);
	assert.equal(harness.messages.length, 2);
	assert.equal(harness.messages[1].message.details.tick, 2);

	// Limit reached: loop stopped, status cleared, no further ticks.
	mock.timers.tick(60_000);
	assert.equal(harness.messages.length, 2);
	assert.equal(lastStatus(harness), undefined);
	assert.equal(harness.entries.at(-1).data.active, false);
	assert.match(harness.notices.at(-1).text, /结束\(已完成 2 次\)/);
});

test("`now` fires immediately", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("1m now x1", harness.ctx);

	mock.timers.tick(0);
	assert.equal(harness.messages.length, 1);
	assert.match(harness.messages[0].message.content, /汇报当前进度/);
});

test("`in <duration>` waits, fires once, then stops", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("in 10s 检查部署", harness.ctx);

	assert.equal(harness.messages.length, 0, "nothing before the delay elapses");
	assert.match(lastStatus(harness), /⏱ 单次/);

	mock.timers.tick(9_999);
	assert.equal(harness.messages.length, 0, "not yet");
	mock.timers.tick(1);

	assert.equal(harness.messages.length, 1);
	const details = harness.messages[0].message.details;
	assert.equal(details.tick, 1);
	assert.equal(details.limit, 1);
	assert.equal(details.intervalMs, undefined, "one-shot carries no repeat interval");
	assert.match(harness.messages[0].message.content, /\[定时任务 #1\/1/);

	// One-shot: no further ticks, task stopped.
	mock.timers.tick(60_000);
	assert.equal(harness.messages.length, 1);
	assert.equal(harness.entries.at(-1).data.active, false);
	assert.match(harness.notices.at(-1).text, /定时任务完成\(已执行 1 次\)/);
});

test("`at HH:MM:SS` fires at the specified clock time", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	const target = clockTime(Date.now() + 30_000);
	await harness.command().handler(`at ${target} 提醒上线`, harness.ctx);

	assert.equal(harness.messages.length, 0);
	assert.match(lastStatus(harness), /→ \d{2}:\d{2}:\d{2} in /);

	mock.timers.tick(15_000);
	assert.equal(harness.messages.length, 0, "too early");
	mock.timers.tick(15_000);
	assert.equal(harness.messages.length, 1);
	assert.match(harness.messages[0].message.content, /\[定时任务 #1\/1 · 计划/);
});

test("`at` combined with `every` and `xN` runs the whole series", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	const target = clockTime(Date.now() + 30_000);
	await harness.command().handler(`at ${target} every 5m x2 巡检`, harness.ctx);

	mock.timers.tick(30_000);
	assert.equal(harness.messages.length, 1);
	assert.equal(harness.messages[0].message.details.tick, 1);
	assert.equal(harness.messages[0].message.details.intervalMs, 300_000);

	mock.timers.tick(300_000);
	assert.equal(harness.messages.length, 2);
	assert.equal(harness.messages[1].message.details.tick, 2);

	mock.timers.tick(300_000);
	assert.equal(harness.messages.length, 2, "series finished");
	assert.equal(harness.entries.at(-1).data.active, false);
});

test("skips a tick while the agent is busy and reports the skip later", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("10s 看看状态", harness.ctx);

	harness.setIdle(false);
	mock.timers.tick(10_000);
	assert.equal(harness.messages.length, 0, "busy agent: tick skipped");

	harness.setIdle(true);
	mock.timers.tick(10_000);
	assert.equal(harness.messages.length, 1);
	assert.equal(harness.messages[0].message.details.skipped, 1);
	assert.match(harness.messages[0].message.content, /1 次触发因为正在忙碌被跳过/);

	// Skip counter resets after being reported.
	mock.timers.tick(10_000);
	assert.equal(harness.messages[1].message.details.skipped, 0);
});

test("a busy one-shot retries after 30s instead of waiting a full interval", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("in 10s 检查部署", harness.ctx);

	harness.setIdle(false);
	mock.timers.tick(10_000);
	assert.equal(harness.messages.length, 0, "due but busy");

	mock.timers.tick(29_999);
	assert.equal(harness.messages.length, 0, "still in the retry window");

	harness.setIdle(true);
	mock.timers.tick(1);
	assert.equal(harness.messages.length, 1);
	assert.equal(harness.messages[0].message.details.skipped, 1);
});

test("stop cancels the loop, and stopping twice warns", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("10s", harness.ctx);
	await harness.command().handler("stop", harness.ctx);

	mock.timers.tick(60_000);
	assert.equal(harness.messages.length, 0);
	assert.equal(lastStatus(harness), undefined);

	await harness.command().handler("stop", harness.ctx);
	assert.equal(harness.notices.at(-1).level, "warning");
});

test("pause freezes the countdown and resume continues from there", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("10s x2 汇报进度", harness.ctx);

	mock.timers.tick(4_000);
	await harness.command().handler("pause", harness.ctx);
	assert.match(harness.notices.at(-1).text, /已暂停\(剩 6s\)/);
	assert.match(lastStatus(harness), /⏸ 10s → #1\/2 · 剩 6s/);
	assert.equal(harness.entries.at(-1).data.paused, true);
	assert.equal(harness.entries.at(-1).data.remainingMs, 6_000);

	// Wall-clock time keeps flowing while paused: no tick, frozen status text.
	mock.timers.tick(120_000);
	assert.equal(harness.messages.length, 0);
	assert.match(lastStatus(harness), /⏸ 10s → #1\/2 · 剩 6s/);

	// Status spelled out while paused.
	await harness.command().handler("status", harness.ctx);
	assert.match(harness.notices.at(-1).text, /定时任务已暂停/);
	assert.match(harness.notices.at(-1).text, /剩 6s ·/);

	await harness.command().handler("resume", harness.ctx);
	assert.match(harness.notices.at(-1).text, /已恢复\(剩 6s 后触发\)/);
	mock.timers.tick(5_999);
	assert.equal(harness.messages.length, 0, "resumed with the frozen remainder");
	mock.timers.tick(1);
	assert.equal(harness.messages.length, 1);
	assert.equal(harness.messages[0].message.details.tick, 1);

	// Normal loop semantics (interval, limit) apply again after resume.
	mock.timers.tick(10_000);
	assert.equal(harness.messages.length, 2);
	assert.equal(harness.messages[1].message.details.tick, 2);
	mock.timers.tick(60_000);
	assert.equal(harness.messages.length, 2);
	assert.equal(harness.entries.at(-1).data.active, false);
});

test("a new /loop replaces a paused task and starts running", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("10s 旧任务", harness.ctx);
	mock.timers.tick(4_000);
	await harness.command().handler("pause", harness.ctx);

	// Replacing a paused task must not inherit the pause.
	await harness.command().handler("10s 新任务", harness.ctx);
	assert.match(harness.notices.at(-1).text, /替换旧任务,定时任务已启动/);
	assert.equal(harness.entries.at(-1).data.paused, false);
	assert.match(lastStatus(harness), /^⏱ 10s → #1 in 10s$/);

	// The frozen remainder of the old task is gone: the new timer fires at its own pace.
	mock.timers.tick(9_999);
	assert.equal(harness.messages.length, 0);
	mock.timers.tick(1);
	assert.equal(harness.messages.length, 1);
	assert.match(harness.messages[0].message.content, /新任务/);
});

test("pausing a scheduled task freezes its target time", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	const target = clockTime(Date.now() + 30_000);
	await harness.command().handler(`at ${target} 提醒上线`, harness.ctx);
	assert.match(lastStatus(harness), /⏱ 单次 → \d{2}:\d{2}:\d{2} in 30s/);

	mock.timers.tick(10_000);
	await harness.command().handler("pause", harness.ctx);
	assert.match(lastStatus(harness), /⏸ 单次 → \d{2}:\d{2}:\d{2} · 剩 20s/);

	// The wall clock passes the planned time; the frozen line must not drift or fire.
	mock.timers.tick(600_000);
	assert.equal(harness.messages.length, 0);
	assert.match(lastStatus(harness), /⏸ 单次 → \d{2}:\d{2}:\d{2} · 剩 20s/);

	// Resuming re-anchors the plan to now + the frozen remainder.
	await harness.command().handler("resume", harness.ctx);
	mock.timers.tick(19_999);
	assert.equal(harness.messages.length, 0);
	mock.timers.tick(1);
	assert.equal(harness.messages.length, 1);
	assert.match(harness.messages[0].message.content, /提醒上线/);
});

test("pause / resume report when there is nothing to toggle", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);

	await harness.command().handler("pause", harness.ctx);
	assert.equal(harness.notices.at(-1).level, "warning");
	assert.match(harness.notices.at(-1).text, /当前没有运行中的任务/);
	await harness.command().handler("resume", harness.ctx);
	assert.equal(harness.notices.at(-1).level, "warning");
	assert.match(harness.notices.at(-1).text, /没有已暂停的任务/);

	await harness.command().handler("6h 汇报", harness.ctx);
	await harness.command().handler("resume", harness.ctx);
	assert.equal(harness.notices.at(-1).level, "warning");
	assert.match(harness.notices.at(-1).text, /没有已暂停的任务/);

	await harness.command().handler("pause", harness.ctx);
	await harness.command().handler("pause", harness.ctx);
	assert.equal(harness.notices.at(-1).level, "warning");
	assert.match(harness.notices.at(-1).text, /已处于暂停状态/);

	await harness.command().handler("resume", harness.ctx);
	assert.match(harness.notices.at(-1).text, /已恢复/);
	await harness.command().handler("stop", harness.ctx);
});

test("a paused loop stays paused across /reload and resumes on demand", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("in 10s 检查部署", harness.ctx);
	mock.timers.tick(4_000);
	await harness.command().handler("pause", harness.ctx);
	await harness.handlers.session_shutdown({ reason: "reload" }, harness.ctx);

	const reloaded = createHarness();
	reloaded.entries.push(...harness.entries);
	await reloaded.handlers.session_start({ reason: "reload" }, reloaded.ctx);
	assert.match(reloaded.notices.at(-1).text, /已暂停/);
	assert.match(lastStatus(reloaded), /⏸ 单次 → .+ · 剩 6s/);

	// A long pause neither expires nor fires the task.
	mock.timers.tick(86_400_000);
	assert.equal(reloaded.messages.length, 0);
	assert.equal(reloaded.notices.filter((notice) => /过期/.test(notice.text)).length, 0);

	await reloaded.command().handler("resume", reloaded.ctx);
	mock.timers.tick(5_999);
	assert.equal(reloaded.messages.length, 0);
	mock.timers.tick(1);
	assert.equal(reloaded.messages.length, 1);
	assert.equal(reloaded.messages[0].message.details.tick, 1);
	assert.equal(reloaded.messages[0].message.details.skipped, 0);
});

test("a paused repeating loop restores without a planned start time", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("10s x3 巡检", harness.ctx);
	mock.timers.tick(4_000);
	await harness.command().handler("pause", harness.ctx);
	await harness.handlers.session_shutdown({ reason: "reload" }, harness.ctx);

	const reloaded = createHarness();
	reloaded.entries.push(...harness.entries);
	await reloaded.handlers.session_start({ reason: "reload" }, reloaded.ctx);
	assert.match(lastStatus(reloaded), /⏸ 10s → #1\/3 · 剩 6s/);

	mock.timers.tick(3_600_000);
	assert.equal(reloaded.messages.length, 0);

	await reloaded.command().handler("resume", reloaded.ctx);
	mock.timers.tick(6_000);
	assert.equal(reloaded.messages.length, 1);
	assert.equal(reloaded.messages[0].message.details.tick, 1);
	mock.timers.tick(10_000);
	assert.equal(reloaded.messages.length, 2);
	assert.equal(reloaded.messages[1].message.details.tick, 2);
});

test("restores an active loop on /reload but not on plain startup", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("10s 汇报", harness.ctx);
	mock.timers.tick(10_000);
	assert.equal(harness.messages.length, 1);

	// /reload tears the runtime down, then a fresh instance restores from the session.
	await harness.handlers.session_shutdown({ reason: "reload" }, harness.ctx);
	const reloaded = createHarness();
	reloaded.entries.push(...harness.entries);
	await reloaded.handlers.session_start({ reason: "reload" }, reloaded.ctx);
	mock.timers.tick(10_000);
	assert.equal(reloaded.messages.length, 1);
	assert.equal(reloaded.messages[0].message.details.tick, 2, "tick numbering continues");

	// Opening the same session later must not silently resume the loop.
	const opened = createHarness();
	opened.entries.push(...harness.entries);
	await opened.handlers.session_start({ reason: "resume" }, opened.ctx);
	mock.timers.tick(60_000);
	assert.equal(opened.messages.length, 0);
});

test("reload restores a pending one-shot, and skips an expired one", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());

	// Pending one-shot: half the delay elapsed before reload.
	const pending = createHarness();
	await pending.handlers.session_start({ reason: "startup" }, pending.ctx);
	await pending.command().handler("in 10s 检查部署", pending.ctx);
	mock.timers.tick(5_000);
	await pending.handlers.session_shutdown({ reason: "reload" }, pending.ctx);

	const resumed = createHarness();
	resumed.entries.push(...pending.entries);
	await resumed.handlers.session_start({ reason: "reload" }, resumed.ctx);
	mock.timers.tick(4_999);
	assert.equal(resumed.messages.length, 0);
	mock.timers.tick(1);
	assert.equal(resumed.messages.length, 1);

	// Expired one-shot: the start time passed while pi was closed.
	const expired = createHarness();
	await expired.handlers.session_start({ reason: "startup" }, expired.ctx);
	await expired.command().handler("in 10s 已错过的任务", expired.ctx);
	await expired.handlers.session_shutdown({ reason: "reload" }, expired.ctx);
	mock.timers.tick(120_000);

	const after = createHarness();
	after.entries.push(...expired.entries);
	await after.handlers.session_start({ reason: "reload" }, after.ctx);
	mock.timers.tick(600_000);
	assert.equal(after.messages.length, 0, "expired one-shot never fires");
	assert.match(after.notices.at(-1).text, /过期,已跳过/);
	assert.equal(after.notices.at(-1).level, "warning");
});

test("rejects intervals below the minimum", async () => {
	const harness = createHarness();
	await harness.handlers.session_start({ reason: "startup" }, harness.ctx);
	await harness.command().handler("1s 汇报", harness.ctx);
	assert.equal(harness.messages.length, 0);
	assert.equal(harness.notices.at(-1).level, "warning");
	assert.match(harness.notices.at(-1).text, /间隔太短/);
});

test("loop tool has two parameters and explicit opt-in guidance", () => {
	const harness = createHarness();
	const tool = harness.tool();
	assert.equal(tool.exposure, "model-only");
	assert.equal(tool.executionMode, "sequential");
	assert.deepEqual(Object.keys(tool.parameters.properties), ["action", "command"]);
	assert.deepEqual(tool.parameters.properties.action.enum, ["get", "cancel", "pause", "resume", "add", "update"]);
	assert.match(tool.description, /仅按用户要求/);
	assert.match(tool.promptGuidelines.join("\n"), /不要主动查询或管理/);
	assert.match(tool.promptGuidelines.join("\n"), /自动 tick 不算授权/);
	assert.equal(harness.entries.length, 0);
	assert.equal(harness.confirmations.length, 0);
});

test("get reads current loop without confirmation or state changes", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	h.ctx.hasUI = false;
	const empty = await h.execute({ action: "get" });
	assert.equal(empty.details.current, null);
	assert.equal(empty.details.changed, false);
	assert.equal(h.entries.length, 0);

	await h.command().handler("10s x3 检查构建", h.ctx);
	mock.timers.tick(4_000);
	const before = h.entries.length;
	const result = await h.execute({ action: "get" });
	assert.equal(result.details.current.message, "检查构建");
	assert.equal(result.details.current.intervalMs, 10_000);
	assert.equal(result.details.current.limit, 3);
	assert.equal(result.details.current.remainingMs, 6_000);
	assert.equal(result.details.current.paused, false);
	assert.equal(result.details.changed, false);
	assert.equal(h.entries.length, before);
	assert.equal(h.confirmations.length, 0);
	// Returned details are not the mutable running task.
	result.details.current.message = "篡改快照";
	mock.timers.tick(6_000);
	assert.match(h.messages[0].message.content, /检查构建/);
});

test("agent add/pause/resume/cancel share the command's state and timers", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	let result = await h.execute({ action: "add", command: "10s x2 检查构建" });
	assert.equal(result.details.changed, true);
	assert.match(h.confirmations[0].message, /当前没有运行中的任务/);
	assert.match(h.confirmations[0].message, /新任务:.*检查构建/);
	assert.equal(h.messages.length, 0);

	mock.timers.tick(4_000);
	result = await h.execute({ action: "pause" });
	assert.equal(result.details.changed, true);
	assert.equal(result.details.current.paused, true);
	assert.equal(result.details.current.remainingMs, 6_000);
	assert.equal(result.details.current.nextAt, undefined);
	assert.equal(h.entries.at(-1).data.paused, true);
	mock.timers.tick(120_000);
	await h.command().handler("status", h.ctx);
	assert.match(h.notices.at(-1).text, /已暂停:剩 6s/);
	assert.equal(h.messages.length, 0);

	result = await h.execute({ action: "resume" });
	assert.equal(result.details.current.paused, false);
	assert.equal(result.details.current.remainingMs, 6_000);
	assert.match(h.confirmations.at(-1).message, /已暂停/);
	mock.timers.tick(6_000);
	assert.equal(h.messages.length, 1);
	assert.equal((await h.execute({ action: "get" })).details.current.ticks, 1);

	result = await h.execute({ action: "cancel" });
	assert.equal(result.details.changed, true);
	assert.equal(result.details.current, null);
	assert.equal(h.entries.at(-1).data.active, false);
	mock.timers.tick(60_000);
	assert.equal(h.messages.length, 1);
	assert.equal(h.confirmations.length, 4);
});

test("update confirms both tasks and fully replaces a paused loop", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	await h.command().handler("10s x5 旧任务", h.ctx);
	mock.timers.tick(10_000);
	await h.command().handler("pause", h.ctx);
	const result = await h.execute({ action: "update", command: "20s x2 新任务" });
	const preview = h.confirmations.at(-1).message;
	assert.match(preview, /当前 loop:.*已暂停.*旧任务/);
	assert.match(preview, /新任务:.*20s.*新任务/);
	assert.match(preview, /重置次数\/倒计时/);
	assert.equal(result.details.current.ticks, 0);
	assert.equal(result.details.current.paused, false);
	assert.equal(result.details.current.remainingMs, 20_000);
	mock.timers.tick(19_999);
	assert.equal(h.messages.length, 1);
	mock.timers.tick(1);
	assert.equal(h.messages.length, 2);
	assert.match(h.messages[1].message.content, /#1\/2.*20s/);
	assert.match(h.messages[1].message.content, /新任务/);
});

for (const action of ["add", "update", "cancel", "pause", "resume"]) {
	test(`refused ${action} leaves the current loop untouched`, async (t) => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
		t.after(() => mock.timers.reset());
		const h = createHarness();
		await h.handlers.session_start({ reason: "startup" }, h.ctx);
		if (action !== "add") await h.command().handler("10s 旧任务", h.ctx);
		if (action === "resume") await h.command().handler("pause", h.ctx);
		const before = (await h.execute({ action: "get" })).details.current;
		const entries = h.entries.length;
		h.setConfirm(async () => false);
		const result = await h.execute({ action, ...(["add", "update"].includes(action) ? { command: "20s 新任务" } : {}) });
		assert.equal(result.details.cancelled, true);
		assert.equal(result.details.changed, false);
		assert.deepEqual(result.details.current, before);
		assert.equal(h.entries.length, entries);
		assert.equal(h.confirmations.length, 1);
	});
}

test("rejects invalid actions/states before asking for confirmation", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	for (const params of [
		{ action: "cancel" }, { action: "pause" }, { action: "resume" },
		{ action: "update", command: "10s" }, { action: "add" },
		{ action: "add", command: "stop" }, { action: "add", command: "1s" },
		{ action: "add", command: "in 10m now" },
		{ action: "add", command: "999999999999999999999s" },
		{ action: "get", command: "10s" },
	]) {
		const result = await h.execute(params);
		assert.equal(result.isError, true, JSON.stringify(params));
		assert.equal(result.details.changed, false);
	}
	await h.command().handler("10s", h.ctx);
	assert.equal((await h.execute({ action: "add", command: "20s" })).isError, true);
	assert.equal((await h.execute({ action: "resume" })).isError, true);
	await h.command().handler("pause", h.ctx);
	assert.equal((await h.execute({ action: "pause" })).isError, true);
	assert.equal(h.confirmations.length, 0);
});

test("no UI, failed confirmation, and abort never change the loop", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	await h.command().handler("10s 旧任务", h.ctx);
	const entries = h.entries.length;
	h.ctx.hasUI = false;
	assert.equal((await h.execute({ action: "update", command: "20s 新任务" })).isError, true);
	assert.equal(h.confirmations.length, 0);
	h.ctx.hasUI = true;
	h.setConfirm(async () => { throw new Error("dialog failed"); });
	assert.equal((await h.execute({ action: "cancel" })).details.cancelled, true);

	const controller = new AbortController();
	controller.abort();
	assert.equal((await h.execute({ action: "cancel" }, controller.signal)).details.cancelled, true);
	assert.equal(h.confirmations.length, 1, "already aborted: no dialog");
	const mid = new AbortController();
	h.setConfirm(async (_title, _message, { signal }) => {
		assert.equal(signal, mid.signal);
		mid.abort();
		return true;
	});
	assert.equal((await h.execute({ action: "cancel" }, mid.signal)).details.cancelled, true);
	assert.equal(h.entries.length, entries);
	mock.timers.tick(10_000);
	assert.match(h.messages[0].message.content, /旧任务/);
});

test("approval cannot overwrite a task changed by a command or session switch", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	await h.command().handler("10s 旧任务", h.ctx);
	h.setConfirm(async () => {
		await h.command().handler("30s 用户的新任务", h.ctx);
		return true;
	});
	const result = await h.execute({ action: "update", command: "20s 过时操作" });
	assert.equal(result.isError, true);
	assert.equal(result.details.changed, false);
	assert.equal(result.details.current.message, "用户的新任务");

	h.setConfirm(async () => {
		await h.handlers.session_shutdown({}, h.ctx);
		return true;
	});
	const entries = h.entries.length;
	const stopped = await h.execute({ action: "update", command: "20s 过时操作" });
	assert.equal(stopped.isError, true);
	assert.equal(stopped.details.current, null);
	assert.equal(h.entries.length, entries);
	mock.timers.tick(60_000);
	assert.equal(h.messages.length, 0);
});

test("relative delay starts at confirmation; stale absolute time is rejected", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	h.setConfirm(async () => { mock.timers.tick(120_000); return true; });
	const delayed = await h.execute({ action: "add", command: "in 10s 检查部署" });
	assert.equal(delayed.details.current.remainingMs, 10_000);
	mock.timers.tick(9_999);
	assert.equal(h.messages.length, 0);
	mock.timers.tick(1);
	assert.equal(h.messages.length, 1);
	const target = clockTime(Date.now() + 10_000);
	const expired = await h.execute({ action: "add", command: `at ${target} 检查上线` });
	assert.equal(expired.isError, true);
	assert.match(expired.content[0].text, /已过期/);
	assert.equal(expired.details.current, null);
});

test("immediate repeating tasks show their first-tick timing before approval", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	await h.execute({ action: "add", command: "3m x5 now 检查构建" });
	assert.match(h.confirmations[0].message, /新任务:立即开始 · 每 3m/);
	assert.equal(h.messages.length, 0);
	mock.timers.tick(0);
	assert.equal(h.messages.length, 1);
	assert.equal(h.messages[0].message.details.tick, 1);
});

test("agent changes persist and paused state restores on reload", async (t) => {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	t.after(() => mock.timers.reset());
	const h = createHarness();
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	await h.execute({ action: "add", command: "in 10s 检查部署" });
	mock.timers.tick(4_000);
	await h.execute({ action: "pause" });
	await h.handlers.session_shutdown({ reason: "reload" }, h.ctx);
	const reloaded = createHarness();
	reloaded.entries.push(...h.entries);
	await reloaded.handlers.session_start({ reason: "reload" }, reloaded.ctx);
	const state = (await reloaded.execute({ action: "get" })).details.current;
	assert.equal(state.paused, true);
	assert.equal(state.remainingMs, 6_000);
	await reloaded.execute({ action: "resume" });
	mock.timers.tick(6_000);
	assert.equal(reloaded.messages.length, 1);
});