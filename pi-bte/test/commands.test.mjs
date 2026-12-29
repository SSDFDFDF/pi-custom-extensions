import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { registerCommands } from "../commands.ts";
import { BteStore } from "../store.ts";
import { DEFAULT_CONFIG } from "../types.ts";

function setup() {
	const store = new BteStore();
	const config = { ...DEFAULT_CONFIG };
	const notifications = [];
	const confirmations = [];
	const ctx = {
		hasUI: true,
		ui: {
			notify: (text, level) => { notifications.push({ text, level }); },
			confirm: async (title, message) => { confirmations.push({ title, message }); return false; },
		},
	};
	let command;
	let paints = 0;
	let writes = 0;
	const pi = { registerCommand(name, def) { assert.equal(name, "bte"); command = def; } };
	registerCommands(pi, store, config, () => paints++);
	store.setPersist(() => writes++);
	const run = async (args) => {
		await command.handler(args, ctx);
		return notifications.at(-1);
	};
	return { run, store, config, ctx, confirmations, complete: command.getArgumentCompletions, counts: () => [paints, writes] };
}

function seed(store) {
	store.createTasks({ items: [{ subject: "Solo" }] });
	store.createBoard({ title: "Work" });
	store.createTasks({ items: [{ subject: "Build" }] });
	store.setBoardDoc({ body: "Notes", updatedAt: 1 });
}

describe("/bte", () => {
	it("keeps aliases, lists all scopes, and reads documents without changing state", async () => {
		const { store, run, counts } = setup();
		seed(store);
		const before = counts();
		const status = await run("");
		assert.deepEqual(await run("show"), status);
		assert.deepEqual(await run("STATUS"), status);
		assert.equal((await run("boards")).text, "* b1: Work  0/1\n  独立  0/1");
		assert.match((await run("doc")).text, /# Work\n\nNotes/);
		assert.equal((await run("list --all")).text, "○ t1@standalone: Solo\n○ t2@b1: Build");
		assert.doesNotMatch((await run("list --board b1")).text, /Solo/);
		assert.doesNotMatch((await run("list --standalone")).text, /Build/);
		assert.equal(store.getState().activeBoardId, "b1");
		assert.deepEqual(counts(), before);
	});

	it("shows compact progress per scope without switching or losing board titles", async () => {
		const { store, run } = setup();
		seed(store);
		store.updateTasks({ items: [{ taskId: "t1", status: "in_progress" }, { taskId: "t2", status: "completed" }] });
		store.createBoard({ title: "Next\nrelease" });
		assert.equal((await run("boards")).text, "  b1: Work  1/1\n* b2: Next release  空\n  独立  0/1 ●1");
		await run("switch standalone");
		const overview = (await run("boards")).text;
		assert.equal(overview, "  b1: Work  1/1\n  b2: Next release  空\n* 独立  0/1 ●1");
		const status = (await run("")).text;
		assert.ok(status.startsWith(overview));
		assert.match(status, /● t1: Solo/);
		assert.doesNotMatch(status, /t2: Build/);
	});

	it("creates and switches boards, with dynamic completion and shared help", async () => {
		const { store, run, complete, counts } = setup();
		assert.equal(complete("switch b"), null);
		await run("new Front end");
		assert.equal(store.getState().activeBoardId, "b1");
		assert.equal(store.listBoards()[0].title, "Front end");
		assert.equal(complete("switch b")[0].description, "Front end");
		assert.equal(complete("list --board ")[0].value, "list --board b1");
		assert.equal(complete("clear --all ")[0].value, "clear --all --doc");
		assert.equal(complete("clear --doc --a")[0].value, "clear --doc --all");
		await run("switch standalone");
		assert.equal(store.getState().activeBoardId, undefined);
		await run("switch b1");
		assert.equal(store.getState().activeBoardId, "b1");
		const help = (await run("help")).text;
		for (const item of complete("")) assert.ok(help.includes(`/bte ${item.value}`));
		assert.deepEqual(counts(), [3, 3]);
	});

	it("rejects unknown, duplicate, incomplete and conflicting arguments without mutations", async () => {
		const { store, run, counts, confirmations } = setup();
		seed(store);
		const before = store.getState();
		const initial = counts();
		for (const args of ["clear --al", "clear --all typo", "clear --doc --doc", "clear --all --all",
			"clear --board", "clear --board b99", "clear --all --board b1", "clear --standalone --doc",
			"clear --board --doc", "clear --standalone --all", "list --doc", "list --board b99", "new",
			"switch", "switch b99", "switch b1 b2", "status extra", "doc --all", "config showWidget=rubbish", "oops"]) {
			assert.equal((await run(args)).level, "error", args);
			assert.deepEqual(store.getState(), before);
		}
		assert.deepEqual(counts(), initial);
		assert.equal(confirmations.length, 0);
	});

	it("clears just the selected tasks and only explicitly selected documents", async () => {
		const { store, run } = setup();
		seed(store);
		await run("clear");
		assert.equal(store.listTasks().length, 0);
		assert.equal(store.getTask("t1").subject, "Solo");
		assert.equal(store.listBoards()[0].doc.body, "Notes");
		await run("switch standalone");
		await run("clear --doc --board b1");
		assert.equal(store.listBoards()[0].doc, undefined);
		assert.equal(store.listTasks().length, 1);
	});

	it("requires interactive confirmation to clear all, including the combined flags", async () => {
		const { store, run, ctx, confirmations, counts } = setup();
		seed(store);
		const before = counts();
		ctx.hasUI = false;
		assert.equal((await run("clear --all")).level, "error");
		ctx.hasUI = true;
		await run("clear --all --doc");
		assert.equal(confirmations.length, 1);
		assert.match(confirmations[0].message, /2 task.*1 document/);
		assert.equal(store.listTasks("*").length, 2);
		assert.deepEqual(counts(), before);
		ctx.ui.confirm = async () => true;
		await run("clear --doc --all");
		assert.equal(store.listTasks("*").length, 0);
		assert.equal(store.listBoards()[0].doc, undefined);
	});

	it("never deletes new work created while the confirmation was open", async () => {
		const { store, run, ctx } = setup();
		seed(store);
		ctx.ui.confirm = async () => {
			store.createTasks({ items: [{ subject: "New" }] });
			return true;
		};
		assert.equal((await run("clear --all")).level, "error");
		assert.equal(store.listTasks("*").length, 3);
	});

	it("persists supported config keys and updates the live config", async (t) => {
		const temp = mkdtempSync(join(tmpdir(), "pi-bte-test-"));
		const original = process.env.PI_CODING_AGENT_DIR;
		t.after(() => {
			if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = original;
			rmSync(temp, { recursive: true, force: true });
		});
		process.env.PI_CODING_AGENT_DIR = temp;
		const { run, config } = setup();
		await run("config showWidget=false");
		await run("config injectContext=0");
		assert.deepEqual(config, { showWidget: false, injectContext: false });
		assert.deepEqual(JSON.parse(readFileSync(join(temp, "pi-bte.config.json"), "utf8")), config);
	});
});
