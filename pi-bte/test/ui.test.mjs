import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	PI_MAX_WIDGET_LINES,
	formatBoardHeaderPlain,
	formatStatusText,
	formatWidgetMoreLine,
	planWidgetLayout,
	refreshUi,
	selectWidgetTasks,
	widgetTaskCapacity,
} from "../ui.ts";
import { DEFAULT_CONFIG, emptyState } from "../types.ts";

function task(id, status, boardId) {
	return {
		id,
		subject: id,
		status,
		boardId,
		createdAt: 0,
		updatedAt: 0,
	};
}

function stateWith(boards, tasks, activeBoardId) {
	const s = emptyState(0);
	s.boards = boards.map((b) => ({
		id: b.id,
		title: b.title,
		createdAt: 0,
		updatedAt: 0,
	}));
	s.tasks = tasks;
	s.activeBoardId = activeBoardId;
	s.nextBoardSeq = boards.length + 1;
	s.nextTaskSeq = tasks.length + 1;
	return s;
}

function render(state, showWidget = true, theme = { fg: (color, text) => color + ":" + text, strikethrough: (text) => `~${text}~` }) {
	const display = {};
	const ui = {
		theme,
		setStatus: (_, text) => { display.status = text; },
		setWidget: (_, lines) => { display.lines = lines; },
	};
	refreshUi({ hasUI: true, ui }, state, { ...DEFAULT_CONFIG, showWidget });
	return display;
}

describe("task status", () => {
	it("keeps empty scopes to a dim status and distinguishes work elsewhere", () => {
		assert.deepEqual(render(emptyState()), { status: "dim:无任务", lines: undefined });
		assert.equal(formatStatusText(emptyState()), "无任务");
		const state = stateWith([{ id: "b1", title: "Work" }], [], "b1");
		assert.deepEqual(render(state), { status: "dim:b1 空", lines: undefined });
		state.tasks.push(task("t1", "pending"), task("t2", "completed"), task("t3", "in_progress"));
		assert.deepEqual(render(state), { status: "dim:b1 空 +3", lines: undefined });
		assert.match(formatStatusText(state), /\* b1: Work  空/);
		assert.deepEqual(render(state, false), { status: undefined, lines: undefined });
	});

	it("keeps pending implicit and separates active, completed and cancelled counts", () => {
		const state = stateWith([], [task("t1", "completed"), task("t2", "in_progress"), task("t3", "pending")]);
		assert.equal(render(state).status, "accent:1/3 ●1");
		state.tasks[2].status = "in_progress";
		assert.equal(render(state).status, "accent:1/3 ●2");
		state.tasks[2].status = "cancelled";
		assert.equal(render(state).status, "accent:1/3 ●1 取消1");
		state.tasks[1].status = "completed";
		assert.deepEqual(render(state), { status: "dim:2/3 取消1", lines: undefined });
	});

	it("uses two marks and strikes only completed and cancelled titles", () => {
		const tasks = ["completed", "in_progress", "pending", "cancelled"].map((s, i) => task(`t${i + 1}`, s, "b1"));
		const state = stateWith([{ id: "b1", title: "Work" }], tasks, "b1");
		const { status, lines } = render(state);
		assert.equal(status, "accent:b1 1/4 ●1 取消1");
		assert.deepEqual(lines, [
			"muted:b1 Work", "success:● dim:t1 success:~t1~", "accent:● dim:t2 accent:t2",
			"muted:○ dim:t3 muted:t3", "dim:○ dim:t4 dim:~t4~",
		]);
		assert.match(formatStatusText(state), /● t1 \(完成\) t1\n● t2 t2\n○ t3 t3\n○ t4 \(取消\) t4/);
		state.activeBoardId = undefined;
		assert.deepEqual(render(state), { status: "dim:独立 空 +4", lines: undefined });
	});

	it("labels closed rows when Pi Web drops the strike or a theme has no styling", (t) => {
		const state = stateWith([], [task("t1", "completed"), task("t2", "in_progress"),
			task("t3", "pending"), task("t4", "cancelled")]);
		const plain = { fg: (_, text) => text, strikethrough: (text) => text };
		assert.deepEqual(render(state, true, plain).lines, ["● t1 (完成) t1", "● t2 t2", "○ t3 t3", "○ t4 (取消) t4"]);
		const key = Symbol.for("@agegr/pi-web/session-liveness/v1");
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		t.after(() => {
			if (previous) Object.defineProperty(globalThis, key, previous);
			else delete globalThis[key];
		});
		globalThis[key] = { version: 1 };
		const { lines } = render(state);
		assert.deepEqual(lines, [
			"success:● dim:t1 success:(完成) t1", "accent:● dim:t2 accent:t2",
			"muted:○ dim:t3 muted:t3", "dim:○ dim:t4 dim:(取消) t4",
		]);
	});

	it("keeps the closed status visible when long task titles are clipped", () => {
		const subject = "分析源码".repeat(30);
		const state = stateWith([], [
			{ ...task("t1", "completed"), subject }, { ...task("t2", "cancelled"), subject }, task("t3", "pending"),
		]);
		const { lines } = render(state, true, { fg: (_, text) => text });
		assert.ok(lines[0].startsWith("● t1 (完成) 分析源码"));
		assert.ok(lines[1].startsWith("○ t2 (取消) 分析源码"));
	});

	it("collapses finished tasks, preserves details and reopens when work resumes", () => {
		const state = stateWith([], [task("t1", "completed"), task("t2", "pending")]);
		const current = state.tasks[1];
		assert.equal(render(state).status, "muted:1/2");
		current.status = "in_progress";
		current.activeForm = "Running\ntests";
		assert.equal(render(state).status, "accent:1/2 ●1");
		assert.match(render(state).lines[1], /accent:Running tests/);
		current.status = "completed";
		assert.deepEqual(render(state), { status: "success:2/2", lines: undefined });
		assert.match(formatStatusText(state), /● t2 \(完成\) t2/);
		current.status = "cancelled";
		assert.deepEqual(render(state), { status: "dim:1/2 取消1", lines: undefined });
		state.tasks[0].status = "cancelled";
		assert.equal(render(state).status, "dim:0/2 取消2");
		current.status = "pending";
		assert.equal(render(state).lines.length, 2);
	});
});

describe("widget layout", () => {
	it("capacity is 10 minus header", () => {
		assert.equal(widgetTaskCapacity(false), 10);
		assert.equal(widgetTaskCapacity(true), 9);
	});

	it("no boards → no header", () => {
		const st = stateWith([], [task("t1", "pending")], undefined);
		const { headerPlain } = planWidgetLayout(st);
		assert.equal(headerPlain, undefined);
	});

	it("active board header; multi-board on one line", () => {
		const one = stateWith(
			[{ id: "b1", title: "Auth" }],
			[task("t1", "pending", "b1")],
			"b1",
		);
		assert.equal(formatBoardHeaderPlain(one), "b1 Auth");

		const multi = stateWith(
			[
				{ id: "b1", title: "Auth" },
				{ id: "b2", title: "UI" },
			],
			[task("t1", "pending", "b1")],
			"b1",
		);
		assert.equal(formatBoardHeaderPlain(multi), "b1 Auth (+1)");
	});

	it("fits → all tasks, normal order, no footer", () => {
		const tasks = [
			task("t1", "completed"),
			task("t2", "pending"),
			task("t3", "in_progress"),
		];
		const sel = selectWidgetTasks(tasks, 10);
		assert.deepEqual(
			sel.shown.map((t) => t.id),
			["t1", "t2", "t3"],
		);
		assert.equal(sel.hidden.length, 0);
	});

	it("over → squeeze finished first; open keep order", () => {
		const tasks = [
			task("t1", "completed"),
			task("t2", "pending"),
			task("t3", "in_progress"),
			task("t4", "completed"),
			task("t5", "pending"),
		];
		const sel = selectWidgetTasks(tasks, 4);
		assert.deepEqual(
			sel.shown.map((t) => t.id),
			["t2", "t3", "t5"],
		);
		assert.ok(sel.hidden.every((t) => t.status === "completed"));
	});

	it("finished fill keeps large ids", () => {
		const tasks = [
			task("t1", "completed"),
			task("t2", "completed"),
			task("t3", "pending"),
			task("t4", "completed"),
			task("t5", "completed"),
		];
		const sel = selectWidgetTasks(tasks, 4);
		assert.deepEqual(
			sel.shown.map((t) => t.id),
			["t3", "t4", "t5"],
		);
		assert.deepEqual(
			sel.hidden.map((t) => t.id),
			["t1", "t2"],
		);
	});

	it("open overflow drops tail", () => {
		const tasks = [
			task("t1", "pending"),
			task("t2", "in_progress"),
			task("t3", "pending"),
			task("t4", "pending"),
			task("t5", "completed"),
		];
		const sel = selectWidgetTasks(tasks, 3);
		assert.deepEqual(
			sel.shown.map((t) => t.id),
			["t1", "t2"],
		);
	});

	it("keeps active tasks near the tail visible without reordering the list", () => {
		const tasks = Array.from({ length: 12 }, (_, i) => task("t" + (i + 1), "pending", "b1"));
		tasks[9].status = tasks[11].status = "in_progress";
		const state = stateWith([{ id: "b1", title: "Build\nwork" }], tasks, "b1");
		const { lines } = render(state);
		assert.equal(lines.length, PI_MAX_WIDGET_LINES);
		assert.match(lines[0], /Build work/);
		assert.match(lines[1], /t1 /);
		assert.match(lines[7], /t10 /);
		assert.match(lines[8], /t12 /);
		assert.equal(lines[9], "dim:… 待办4");
	});

	it("aligns titles for different ID lengths and counts each omitted state", () => {
		const tasks = [task("t9", "pending"), task("t10", "in_progress")];
		const { lines } = render(stateWith([], tasks));
		assert.match(lines[0], /dim:t9  muted:t9$/);
		assert.match(lines[1], /dim:t10 accent:t10$/);
		tasks.push(task("t11", "completed"), task("t12", "cancelled"));
		assert.equal(formatWidgetMoreLine(selectWidgetTasks(tasks, 1)), "… 待办1 进行1 完成1 取消1");
	});

	it("marks omitted rows separately from available work", () => {
		const sel = selectWidgetTasks(
			[
				task("t1", "pending"),
				task("t2", "completed"),
				task("t3", "completed"),
			],
			2,
		);
		assert.equal(formatWidgetMoreLine(sel), "… 完成2");
		assert.equal(formatWidgetMoreLine(selectWidgetTasks([], 10)), "");
	});

	it("plan with board + many tasks stays within Pi budget", () => {
		const tasks = Array.from({ length: 15 }, (_, i) =>
			task(`t${i + 1}`, i < 4 ? "pending" : "completed", "b1"),
		);
		const st = stateWith([{ id: "b1", title: "Work" }], tasks, "b1");
		const { headerPlain, selection } = planWidgetLayout(st);
		assert.ok(headerPlain);
		const lines =
			1 + selection.shown.length + (selection.hidden.length > 0 ? 1 : 0);
		assert.ok(lines <= PI_MAX_WIDGET_LINES);
		assert.ok(selection.shown.some((t) => t.id === "t1"));
	});
});
