import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { default: compactTurns } = await createJiti(import.meta.url).import("../index.ts");
const originalDir = process.env.PI_CODING_AGENT_DIR;
let agentDir, config, log;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "compact-turns-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	config = join(agentDir, "compact-turns.config.json");
	log = join(agentDir, "compact-turns.log.jsonl");
});

afterEach(() => {
	if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalDir;
	rmSync(agentDir, { recursive: true, force: true });
});

function events() {
	return readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function session({ bind = true } = {}) {
	const handlers = new Map();
	const notices = [], calls = [];
	const manager = SessionManager.inMemory();
	let command, footer;
	const ctx = {
		sessionManager: manager,
		hasUI: true,
		ui: {
			notify: (text, level) => notices.push({ text, level }),
			setStatus: (_key, text) => { footer = text; },
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		compact: ({ onComplete }) => {
			calls.push(["manual"]);
			compact("manual");
			onComplete({});
		},
	};
	function emit(type, fields = {}) {
		return handlers.get(type)?.({ type, ...fields }, ctx);
	}
	function compact(reason, keep = null) {
		manager.appendCompaction("summary", keep, 1000);
		emit("session_compact", { reason });
	}
	function message(role, stopReason = "stop", content = []) {
		return manager.appendMessage({ role, stopReason, content, timestamp: Date.now() });
	}
	const host = {
		sessionManager: manager,
		autoCompactionEnabled: true,
		async _runAutoCompaction(reason, retry) {
			calls.push([reason, retry]);
			compact(reason);
			return false;
		},
	};
	compactTurns({
		on: (name, fn) => handlers.set(name, fn),
		getSettings: () => ({ compaction: { enabled: host.autoCompactionEnabled } }),
		registerCommand(name, definition) {
			assert.equal(name, "compact-turns");
			command = definition.handler;
		},
	});
	if (bind) AgentSession.prototype._bindExtensionCore.call(host, { bindCore() {} });
	emit("session_start", { reason: "startup" });
	return {
		ctx, host, manager, emit, message, compact, calls, notices,
		get footer() { return footer; },
		async run(input = "") {
			await command(input, ctx);
			return notices.at(-1).text;
		},
		round() {
			message("user");
			message("assistant");
			return emit("agent_settled");
		},
	};
}

test("默认关闭，单会话启用时计入已有回复，切换或重载后失效", async () => {
	const a = session(), b = session();
	await a.round();
	assert.equal(a.calls.length, 0);
	assert.match(await a.run("2"), /仅本次会话.*模型回复 1\/2/);
	await a.round();
	await b.round();
	assert.deepEqual(a.calls, [["threshold", false]]);
	assert.equal(b.calls.length, 0);
	assert.equal(a.footer, "模型回复 0/2");
	await a.run("off");
	assert.equal(a.footer, undefined);
	for (const reason of ["new", "resume", "fork", "clone", "reload"]) {
		await a.run("1");
		a.emit("session_start", { reason });
		assert.match(await a.run(), /关闭/);
	}
	assert.equal(existsSync(config), false);
});

test("全局接管已启动和新会话，按各自上下文计数并在工具链中同步关闭", async () => {
	const a = session(), b = session();
	await b.run("5");
	await b.round();
	await a.run("global 2");
	assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { globalLimit: 2 });
	const c = session();
	assert.match(await b.run("off"), /全局.*1\/2/);
	assert.match(await b.run("3"), /全局.*1\/2/);
	assert.match(await c.run(), /全局.*0\/2/);
	await a.round();
	b.message("assistant", "toolUse");
	await b.emit("turn_start");
	assert.deepEqual(b.calls, [["threshold", false]]);
	assert.equal(a.calls.length, 0);
	a.message("assistant", "toolUse");
	await c.run("global off");
	await a.emit("turn_start");
	assert.equal(a.calls.length, 0);
	assert.match(await b.run(), /关闭/);
	assert.match(await session().run(), /关闭/);
});

test("单次提问连续调用工具，达到 90 条回复就在下一请求前压缩，平行调用只计一次", async () => {
	const s = session();
	s.ctx.isIdle = () => false;
	await s.run("90");
	s.message("user");
	for (let i = 1; i <= 103; i++) {
		s.message("assistant", "toolUse", [{ type: "toolCall" }, { type: "toolCall" }]);
		s.message("toolResult");
		s.message("toolResult");
		await s.emit("turn_start");
		await s.emit("turn_start");
		assert.equal(s.calls.length, i < 90 ? 0 : 1);
	}
	s.ctx.isIdle = () => true;
	s.message("assistant");
	await s.emit("agent_settled");
	assert.deepEqual(s.calls, [["threshold", false]]);
	assert.match(s.notices.at(-1).text, /compact-turns.*90\/90/);
	assert.match(await s.run(), /14\/90/);
	assert.deepEqual(events().map(e => [e.boundary, e.event, e.count]), [
		["turn_start", "trigger", 90], ["turn_start", "completed", 90],
	]);
});

test("错误、中止、截断和已隐藏的回复不计入，切换分支重新读取投影", async () => {
	const s = session();
	await s.run("3");
	const first = s.message("assistant", "stop", [{ type: "toolCall" }]);
	for (const stop of ["aborted", "error", "length"]) s.message("assistant", stop);
	s.manager.appendContextEdit(s.message("assistant"), null);
	s.message("assistant", "toolUse");
	await s.emit("turn_start");
	assert.equal(s.footer, "模型回复 2/3");
	s.manager.branch(first);
	s.emit("session_tree");
	assert.equal(s.footer, "模型回复 1/3");
	assert.equal(s.calls.length, 0);
});

test("手动、Token 和溢出压缩沿用 Pi 保留的尾部，不重复发起也不冒记来源", async () => {
	const s = session();
	await s.run("1");
	for (const reason of ["manual", "threshold", "overflow"]) {
		const keep = s.message("assistant");
		s.compact(reason, keep);
		await s.emit("turn_start");
		await s.emit("agent_settled");
		assert.equal(s.footer, "模型回复 1/1");
	}
	s.compact("manual");
	assert.equal(s.footer, "模型回复 0/1");
	assert.equal(s.calls.length, 0);
	assert.equal(existsSync(log), false);
	assert.equal(s.notices.length, 1);
});

test("历史过短时保留计数，下一条新回复才重新判断", async () => {
	const s = session();
	await s.run("1");
	const original = s.host._runAutoCompaction;
	s.host._runAutoCompaction = async () => false;
	await s.round();
	assert.match(s.notices.at(-1).text, /没有可压缩的历史/);
	assert.match(await s.run(), /1\/1/);
	s.host._runAutoCompaction = original;
	await s.emit("turn_start");
	await s.emit("agent_settled");
	assert.equal(s.calls.length, 0);
	await s.round();
	assert.equal(s.calls.length, 1);
	assert.deepEqual(events().map(e => e.event), ["trigger", "skipped", "trigger", "completed"]);
});

test("取消或失败后同一条回复不重复压缩，Pi 主动取消也受尊重", async () => {
	const s = session();
	await s.run("1");
	s.message("assistant");
	s.emit("session_compact_failed", { reason: "threshold", aborted: true });
	await s.emit("agent_settled");
	assert.equal(existsSync(log), false);
	for (const aborted of [true, false]) {
		s.host._runAutoCompaction = async reason => {
			s.emit("session_compact_failed", { reason, aborted });
			return false;
		};
		await s.round();
		await s.emit("turn_start");
	}
	assert.equal(s.footer, "模型回复 3/1");
	assert.deepEqual(events().map(e => e.event), ["trigger", "cancelled", "trigger", "failed"]);
});

test("Pi 禁用自动压缩、正在压缩、已中止或有待处理消息时不抢占", async () => {
	const s = session();
	await s.run("1");
	s.host.autoCompactionEnabled = false;
	await s.round();
	assert.match(await s.run(), /暂停/);
	s.host.autoCompactionEnabled = true;
	s.host.isCompacting = true;
	await s.emit("turn_start");
	s.host.isCompacting = false;
	s.host._agentRunAbortRequested = true;
	await s.emit("turn_start");
	s.host._agentRunAbortRequested = false;
	await s.emit("agent_settled", { aborted: true });
	s.ctx.hasPendingMessages = () => true;
	await s.emit("agent_settled");
	assert.equal(s.calls.length, 0);
	s.ctx.hasPendingMessages = () => false;
	let finish, started = 0;
	s.host._runAutoCompaction = () => new Promise(resolve => { started++; finish = resolve; });
	const pending = s.emit("turn_start");
	await s.round();
	assert.equal(started, 1);
	finish(false);
	await pending;
});

test("找不到 Pi 内部入口时只允许空闲触发，不中断工具链", async () => {
	const s = session({ bind: false });
	assert.match(await s.run("1"), /仅支持空闲/);
	s.message("assistant", "toolUse");
	s.ctx.isIdle = () => false;
	await s.emit("turn_start");
	await s.emit("agent_settled");
	assert.equal(s.calls.length, 0);
	s.ctx.isIdle = () => true;
	await s.emit("agent_settled");
	assert.deepEqual(s.calls, [["manual"]]);
	assert.equal(s.footer, "模型回复 0/1");
});

test("非法参数不改动规则，损坏的全局配置可用命令修复", async () => {
	const s = session();
	await s.run("2");
	await s.round();
	for (const input of ["0", "-1", "1.5", "global", "global 1e3", "global off extra", "9999999999999999999"]) {
		assert.match(await s.run(input), /正整数/);
	}
	assert.match(await s.run(), /1\/2/);
	assert.equal(existsSync(config), false);
	writeFileSync(config, "{oops");
	await s.round();
	assert.equal(s.calls.length, 0);
	assert.match(await s.run(), /暂停/);
	assert.match(await s.run("global 3"), /全局.*2\/3/);
});
