import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import { BteStore } from "../store.ts";
import { ensureToolAccess, registerTools } from "../tools.ts";

function captureTools() {
	const tools = new Map();
	const store = new BteStore();
	const snapshots = [];
	let paints = 0;
	store.setPersist((customType, data) => snapshots.push({ type: "custom", customType, data }));
	registerTools({ registerTool: (def) => tools.set(def.name, def) }, store, () => paints++);
	const call = (name, params) => tools.get(name).execute("test", params);
	return { tools, store, snapshots, paints: () => paints, call };
}

describe("tool discovery", () => {
	const { tools } = captureTools();
	const direct = ["create_tasks", "update_tasks", "list_tasks"];
	const deferred = ["get_tasks", "clear_tasks", "board", "board_doc"];

	it("declares three core operations and groups four optional tools under bte", () => {
		for (const name of direct) assert.equal(tools.get(name).exposure, "direct");
		for (const name of deferred) {
			assert.equal(tools.get(name).exposure, "deferred");
			assert.equal(tools.get(name).namespace.name, "bte");
		}
		for (const tool of tools.values()) assert.equal(tool.promptSnippet, undefined);
	});

	it("does not change the loadout when Pi can discover tools", () => {
		for (const discovery of [
			{ name: "codemode", sourceInfo: { source: "builtin" } },
			{ name: "tool_search", reachesTools: () => "all" },
		]) {
			ensureToolAccess({
				getActiveTools: () => [...direct, discovery.name, "board"],
				getAllTools: () => [...tools.values(), discovery],
				setActiveTools: () => assert.fail("unexpected activation"),
			});
		}
	});

	it("only adds missing registered bte tools when discovery is inactive", () => {
		let active = ["read", ...direct, "board_doc"];
		const pi = {
			getActiveTools: () => active,
			getAllTools: () => [
				...[...tools.values()].filter((t) => !["clear_tasks", "board"].includes(t.name)),
				{ name: "board", exposure: "deferred", namespace: { name: "other" } },
				{ name: "tool_search", sourceInfo: { source: "builtin" } },
			],
			setActiveTools: (names) => { active = names; },
		};
		ensureToolAccess(pi);
		assert.deepEqual(active, ["read", ...direct, "board_doc", "get_tasks"]);
		ensureToolAccess({ ...pi, setActiveTools: () => assert.fail("duplicate activation") });
	});
});

describe("tool schemas", () => {
	it("exposes seven closed objects with independent task schemas", () => {
		const { tools } = captureTools();
		const required = {
			create_tasks: ["tasks"], update_tasks: ["tasks"], get_tasks: ["ids"],
			list_tasks: [], clear_tasks: ["scope"], board: ["action"], board_doc: ["action"],
		};
		assert.deepEqual([...tools.keys()].sort(), Object.keys(required).sort());
		for (const [name, tool] of tools) {
			const schema = tool.parameters;
			assert.equal(schema.type, "object");
			assert.equal(schema.additionalProperties, false);
			assert.deepEqual(schema.required ?? [], required[name]);
			assert.doesNotMatch(JSON.stringify(schema), /anyOf|oneOf|taskId|boardId/);
			if (name.endsWith("_tasks")) assert.equal(schema.properties.action, undefined);
		}
	});

	for (const [name, input] of [
		["create_tasks", { tasks: [{ title: "A" }], taskIds: ["t1"] }],
		["create_tasks", { tasks: [{ title: "A" }, { id: "t1", status: "completed" }] }],
		["create_tasks", { tasks: [{ title: "  " }] }],
		["create_tasks", { tasks: [{ title: "A", status: "deleted" }] }],
		["create_tasks", { tasks: [{ title: "A" }], board_id: "*" }],
		["update_tasks", {}],
		["update_tasks", { tasks: [] }],
		["update_tasks", { tasks: [{ id: "t1" }] }],
		["update_tasks", { tasks: [{ title: "not an update", status: "pending" }] }],
		["update_tasks", { tasks: [{ id: "t1", status: "completed" }], board_id: "b1" }],
		["get_tasks", { ids: [] }],
		["list_tasks", { status: "unknown" }],
		["clear_tasks", {}],
		["clear_tasks", { scope: "al" }],
		["clear_tasks", { scope: "current", typo: true }],
		["board", { action: "delete", boardId: "b1" }],
		["board_doc", { action: "clear", board_id: "" }],
	]) {
		it(`rejects ${name} ${JSON.stringify(input)} before mutation`, async () => {
			const { tools, call, snapshots, paints } = captureTools();
			assert.equal(Value.Check(tools.get(name).parameters, input), false);
			assert.equal((await call(name, input)).isError, true);
			assert.equal(snapshots.length, 0);
			assert.equal(paints(), 0);
		});
	}
});

describe("task operations", () => {
	it("appends, patches by ID, and keeps the explanation out of task state", async () => {
		const { call, store, paints, snapshots, tools } = captureTools();
		const created = await call("create_tasks", { tasks: [{ title: "One" }, { title: "Two" }] });
		assert.match(created.content[0].text, /t1, t2/);
		assert.equal(store.getTask("t1").status, "pending");
		await call("create_tasks", { tasks: [{ title: "Three" }] });
		const args = {
			tasks: [{ id: "t1", status: "in_progress" }, { id: "t2", status: "in_progress" }],
			explanation: "Starting both checks",
		};
		const result = await call("update_tasks", args);
		assert.equal(result.details.explanation, args.explanation);
		assert.equal(snapshots.at(-1).data.explanation, undefined);
		assert.deepEqual(store.listTasks().map((t) => t.status), ["in_progress", "in_progress", "pending"]);
		assert.deepEqual(result.details.changedIds, ["t1", "t2"]);
		assert.equal(paints(), 3);
		const theme = { fg: (_c, t) => t, bold: (t) => t };
		const display = tools.get("update_tasks").renderCall(args, theme);
		assert.match(display.render?.(100).join(" ") ?? String(display), /Starting both checks/);
	});

	it("shows a bounded update summary without changing model receipts or replayed results", async () => {
		const { call, tools } = captureTools();
		await call("create_tasks", { tasks: ["A", "B", "C", "D"].map((title) => ({ title })) });
		const result = await call("update_tasks", { tasks: [
			{ id: "t1", status: "deleted" }, { id: "t2", status: "completed" },
			{ id: "t3", status: "in_progress" }, { id: "t4", status: "cancelled" },
		] });
		await call("update_tasks", { tasks: [{ id: "t3", status: "completed" }] });
		const render = (expanded) => {
			const view = tools.get("update_tasks").renderResult(result, { expanded }, { fg: (_, t) => t }, {});
			return (view.render?.(120).join(" ") ?? String(view)).trim();
		};
		assert.equal(render(false), "删除 t1 · ● t2 (完成) · ● t3 · +1");
		assert.equal(render(true), "删除 t1 · ● t2 (完成) · ● t3 · ○ t4 (取消)");
		assert.equal(result.content[0].text, "Updated 3 task(s). Deleted t1.");
	});

	it("returns an array of public fields even for one ID; missing IDs fail the read", async () => {
		const { call, paints } = captureTools();
		await call("create_tasks", { tasks: [{ title: "One", active_form: "Working" }, { title: "Two" }] });
		const result = await call("get_tasks", { ids: ["t1"] });
		const tasks = JSON.parse(result.content[0].text);
		assert.equal(tasks.length, 1);
		assert.equal(tasks[0].title, "One");
		assert.equal(tasks[0].active_form, "Working");
		assert.equal(tasks[0].board_id, "standalone");
		assert.equal(tasks[0].subject, undefined);
		const multi = await call("get_tasks", { ids: ["t2", "t1"] });
		assert.deepEqual(JSON.parse(multi.content[0].text).map((t) => t.id), ["t2", "t1"]);
		assert.equal((await call("get_tasks", { ids: ["t1", "t99"] })).isError, true);
		assert.equal(paints(), 1);
	});

	it("rejects a bad batch without consuming IDs, changing state, painting or persisting", async () => {
		const { call, store, paints, snapshots } = captureTools();
		const empty = store.getState();
		const bad = await call("create_tasks", { tasks: [{ title: "OK" }, { title: "Bad", depends_on: ["t99"] }] });
		assert.equal(bad.isError, true);
		assert.deepEqual(store.getState(), empty);
		await call("create_tasks", { tasks: [{ title: "A" }, { title: "B" }] });
		const before = store.getState();
		for (const invalid of [{ id: "t2", depends_on: ["t2"] }, { id: "t1", title: "Duplicate" },
			{ id: "t2", board_id: "b99" }, { id: "t2", status: "deleted", title: "Conflict" }]) {
			const result = await call("update_tasks", { tasks: [{ id: "t1", status: "completed" }, invalid] });
			assert.equal(result.isError, true);
			assert.deepEqual(store.getState(), before);
		}
		assert.equal(paints(), 1);
		assert.equal(snapshots.length, 1);
	});

	it("replaces only explicit dependency lists and unlinks moves", async () => {
		const { call, store } = captureTools();
		await call("create_tasks", { tasks: [{ title: "First" }, { title: "Second" }] });
		await call("create_tasks", { tasks: [{ title: "Last", depends_on: ["t1"], blocks: ["t2"] }] });
		const patch = (fields) => call("update_tasks", { tasks: [{ id: "t3", ...fields }] });
		await patch({ title: "Renamed" });
		assert.deepEqual(store.getTask("t3").blockedBy, ["t1"]);
		await patch({ depends_on: ["t2", "t2"], blocks: [] });
		assert.deepEqual(store.getTask("t3").blockedBy, ["t2"]);
		assert.equal(store.getTask("t3").blocks, undefined);
		await call("board", { action: "create", title: "Other" });
		await call("update_tasks", { tasks: [{ id: "t2", board_id: "b1" }] });
		assert.equal(store.getTask("t3").blockedBy, undefined);
		assert.equal((await patch({ depends_on: ["t2"] })).isError, true);
		await patch({ board_id: "b1", depends_on: ["t2"] });
		assert.deepEqual(store.getTask("t3").blockedBy, ["t2"]);
		await patch({ board_id: "standalone" });
		assert.equal(store.getTask("t3").boardId, undefined);
		assert.equal(store.getTask("t3").blockedBy, undefined);
	});

	it("separates deletion receipts from cancellations and snapshots final dependencies", async () => {
		const { call, store } = captureTools();
		await call("create_tasks", { tasks: [{ title: "Remove" }] });
		await call("create_tasks", { tasks: [{ title: "Keep", depends_on: ["t1"] }] });
		const result = await call("update_tasks", { tasks: [
			{ id: "t2", status: "cancelled" }, { id: "t1", status: "deleted" },
		] });
		assert.match(result.content[0].text, /Updated 1.*Deleted t1/);
		assert.deepEqual(result.details.deletedIds, ["t1"]);
		assert.deepEqual(result.details.focusTasks, store.listTasks());
		assert.equal(store.getTask("t1"), undefined);
		assert.equal(store.getTask("t2").status, "cancelled");
		assert.equal(store.getTask("t2").blockedBy, undefined);
	});

	it("renders list marks from the requested scope without changing the wire result", async () => {
		const { call, tools } = captureTools();
		await call("create_tasks", { tasks: [{ title: "A" }, { title: "B", status: "completed" }] });
		const filtered = await call("list_tasks", { status: "completed" });
		const all = await call("list_tasks", { scope: "all" });
		await call("clear_tasks", { scope: "all" });
		const render = (result) => {
			const view = tools.get("list_tasks").renderResult(result, {}, { fg: (_, t) => t }, {});
			return view.render?.(120).map((line) => line.trimEnd()).join("\n") ?? String(view);
		};
		assert.equal(render(filtered), "● t2: B (完成)");
		assert.equal(render(all), "○ t1@standalone: A\n● t2@standalone: B (完成)");
		assert.equal(filtered.content[0].text, "[x] t2: B");
		assert.equal(all.content[0].text, "[ ] t1@standalone: A\n[x] t2@standalone: B");
	});

	it("filters list results without narrowing the snapshot or changing focus", async () => {
		const { call, store } = captureTools();
		await call("board", { action: "create", title: "Board" });
		await call("create_tasks", { tasks: [{ title: "A" }, { title: "B", status: "completed" }] });
		await call("create_tasks", { board_id: "standalone", tasks: [{ title: "C" }] });
		const result = await call("list_tasks", { board_id: "b1", status: "completed" });
		assert.equal(result.details.focusBoardId, "b1");
		assert.deepEqual(result.details.scopedTasks.map((t) => t.id), ["t2"]);
		assert.equal(result.details.tasks.length, 3);
		assert.equal((await call("list_tasks", {})).details.scopedTasks.length, 2);
		const all = await call("list_tasks", { scope: "all" });
		assert.match(all.content[0].text, /t1@b1/);
		assert.match(all.content[0].text, /t3@standalone/);
		assert.equal(store.getState().activeBoardId, "b1");
	});

	it("rejects ambiguous or unknown scopes; clears only the requested scope", async () => {
		const { call, store } = captureTools();
		await call("create_tasks", { tasks: [{ title: "Standalone" }] });
		await call("board", { action: "create" });
		await call("board_doc", { action: "set", body: "Keep" });
		await call("create_tasks", { tasks: [{ title: "In board" }] });
		for (const name of ["list_tasks", "clear_tasks"]) {
			for (const params of [{ scope: "board" }, { scope: "all", board_id: "b1" }, { scope: "board", board_id: "b9" }]) {
				assert.equal((await call(name, params)).isError, true);
			}
		}
		assert.equal(store.listTasks("*").length, 2);
		await call("clear_tasks", { scope: "board", board_id: "b1" });
		assert.equal(store.listTasks("*")[0].id, "t1");
		await call("clear_tasks", { scope: "all" });
		assert.equal(store.listTasks("*").length, 0);
		assert.equal(store.listBoards()[0].doc.body, "Keep");
	});
});

describe("optional boards and restoration", () => {
	it("rejects irrelevant fields and missing action parameters", async () => {
		const { call, snapshots } = captureTools();
		for (const params of [{ action: "list", delete_tasks: true }, { action: "switch" },
			{ action: "rename", board_id: "b1" }, { action: "create", board_id: "b1" }, { action: "delete" }]) {
			assert.equal((await call("board", params)).isError, true);
		}
		for (const params of [{ action: "set" }, { action: "get", body: "extra" },
			{ action: "clear", title: "extra" }, { action: "get", board_id: "b99" }]) {
			assert.equal((await call("board_doc", params)).isError, true);
		}
		assert.equal(snapshots.length, 0);
	});

	it("uses snake_case for switching, documents, renaming and deleting", async () => {
		const { call, store } = captureTools();
		await call("board", { action: "create", activate: false });
		assert.equal(store.getState().activeBoardId, undefined);
		await call("board", { action: "switch", board_id: "b1" });
		await call("board", { action: "rename", board_id: "b1", title: "Work" });
		await call("board_doc", { action: "set", body: "notes" });
		await call("create_tasks", { tasks: [{ title: "A" }] });
		await call("board", { action: "switch", board_id: "standalone" });
		assert.equal(store.getState().activeBoardId, undefined);
		assert.match((await call("board_doc", { action: "get", board_id: "b1" })).content[0].text, /# Work\n\nnotes/);
		await call("board_doc", { action: "clear", board_id: "b1" });
		assert.equal(store.listBoards()[0].doc, undefined);
		await call("board", { action: "delete", board_id: "b1", delete_tasks: true });
		assert.equal(store.listTasks("*").length, 0);
	});

	it("replays old and new results and custom entries in branch order", async () => {
		const { call, snapshots } = captureTools();
		const created = await call("create_tasks", { tasks: [{ title: "Old" }] });
		const updated = await call("update_tasks", { tasks: [{ id: "t1", title: "New" }] });
		const entry = (toolName, { details }) => ({ type: "message", message: { role: "toolResult", toolName, details } });
		const restored = new BteStore();
		const replay = (...entries) => restored.reconstructFromSession({ sessionManager: { getBranch: () => entries } });
		for (const name of ["create_tasks", "update_tasks", "list_tasks", "get_tasks", "clear_tasks"]) {
			replay(entry("task", created), entry(name, updated), entry("unrelated", created));
			assert.equal(restored.getTask("t1").subject, "New");
		}
		replay(snapshots[1], entry("task", created));
		assert.equal(restored.getTask("t1").subject, "Old");
		replay(entry("task", created), snapshots[1]);
		assert.equal(restored.getTask("t1").subject, "New");
	});
});
