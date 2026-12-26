/**
 * Independent identities while session-rollover is enabled.
 *
 * A gateway meters a conversation by the client session id, so a fork or
 * subagent that inherits the parent's `session_id` is charged to the parent's
 * quota. These tests pin the two ways the switch reaches client-mimic: the
 * persisted `session-rollover.config.json` and the live `SESSION_LIMIT_TOGGLE`
 * bus event.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import clientMimic from "./index.ts";
import { identityStorePath, loadIdentityStore, uuidV7 } from "./codex-identity.ts";
import { SESSION_LIMIT_TOGGLE } from "./isolation.ts";

async function isolated(run: (dir: string) => Promise<void>, rollover?: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "mimic-independent-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(join(dir, "client-mimic.config.json"), JSON.stringify({
		enabled: true, active: "codex", systemPrompt: { mode: "off" },
	}));
	if (rollover !== undefined) {
		writeFileSync(join(dir, "session-rollover.config.json"), JSON.stringify(rollover));
	}
	try {
		await run(dir);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Persisting refreshes updatedAt; identity comparisons ignore it. */
function withoutTimestamp(record: { updatedAt: string }) {
	const { updatedAt: _, ...ids } = record;
	return ids;
}

test("the local copy of the toggle channel matches the shared contract", async (t) => {
	// client-mimic must stay installable without ../shared, so it duplicates the
	// channel name. The specifier is computed so a standalone checkout still type
	// checks; skipped when the shared module is absent.
	const specifier = "../shared/session-limit.ts";
	if (!existsSync(new URL(specifier, import.meta.url))) {
		t.skip("../shared/session-limit.ts is not available");
		return;
	}
	const shared = await import(specifier);
	assert.equal(SESSION_LIMIT_TOGGLE, shared.SESSION_LIMIT_TOGGLE);
});

function harness(id = uuidV7()) {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const bus = new Map<string, Array<(data: unknown) => void>>();
	const notices: Array<{ text: string; level: string }> = [];
	let parent: string | undefined;
	const manager = { getSessionId: () => id, getHeader: () => ({ parentSession: parent }) };
	const ctx = {
		hasUI: true,
		ui: { notify: (text: string, level: string) => notices.push({ text, level }), setStatus() {} },
		sessionManager: manager,
		isIdle: () => true,
		hasPendingMessages: () => false,
	};
	clientMimic({
		registerFlag() {},
		getFlag: () => undefined,
		on: (event: string, handler: any) => handlers.set(event, handler),
		registerCommand() {},
		registerProvider() {},
		events: {
			emit: (channel: string, data: unknown) => bus.get(channel)?.forEach((handler) => handler(data)),
			on: (channel: string, handler: (data: unknown) => void) => {
				bus.set(channel, [...(bus.get(channel) ?? []), handler]);
				return () => {};
			},
		},
	} as unknown as ExtensionAPI);
	return {
		id, manager, notices,
		start(reason = "startup", parentPath?: string) {
			parent = parentPath;
			handlers.get("session_start")!({ reason }, ctx);
		},
		toggle(enabled: boolean, globalEnabled = enabled) {
			bus.get(SESSION_LIMIT_TOGGLE)?.forEach((handler) => handler({ manager, enabled, globalEnabled }));
		},
		headers() {
			const headers: Record<string, string | null> = {};
			handlers.get("before_provider_headers")!({ headers }, ctx);
			return headers;
		},
		record: () => loadIdentityStore(identityStorePath()).byPiSession[id],
	};
}

test("an enabled switch gives every fork and subagent its own independent root", async () => {
	await isolated(async () => {
		const root = harness();
		root.start();
		const child = harness();
		child.start("fork", `/tmp/${root.id}.jsonl`);
		const grandchild = harness();
		grandchild.start("fork", `/tmp/${child.id}.jsonl`);

		const ids = [root, child, grandchild].map((h) => h.record());
		assert.equal(new Set(ids.map((r) => r.sessionId)).size, 3, "no shared session id");
		assert.equal(new Set(ids.map((r) => r.threadId)).size, 3, "no shared thread id");
		assert.equal(new Set(ids.map((r) => r.installationId)).size, 3, "no shared installation id");
		assert.equal(new Set(ids.map((r) => r.claudeSessionId)).size, 3, "no shared Claude session id");
		assert.equal(new Set(ids.map((r) => r.deviceId)).size, 3, "no shared device id");
		assert.equal(new Set(ids.map((r) => r.windowId)).size, 3, "no shared window id");
		for (const record of ids) {
			assert.equal(record.sessionId, record.threadId, "each conversation is a root");
			assert.equal(record.parentThreadId, undefined, "no parent thread header");
		}
		// The parent's own identity is never touched by its children.
		assert.equal(child.headers()["session-id"], child.record().sessionId);
		assert.equal(root.headers()["session-id"], root.record().sessionId);
	}, { globalEnabled: true });
});

test("a disabled or absent switch keeps the historical parent inheritance", async () => {
	for (const rollover of [undefined, { globalEnabled: false }, { globalEnabled: "true" }, "{broken"]) {
		await isolated(async () => {
			const root = harness();
			root.start();
			const child = harness();
			child.start("fork", `/tmp/${root.id}.jsonl`);
			assert.equal(child.record().sessionId, root.record().sessionId, String(rollover));
			assert.equal(child.record().parentThreadId, root.record().threadId, String(rollover));
			assert.notEqual(child.record().threadId, root.record().threadId, String(rollover));
		}, rollover);
	}
});

test("a child that already inherited detaches once on its next start, and stays detached", async () => {
	await isolated(async (dir) => {
		// Inherited before the switch existed.
		const root = harness();
		root.start();
		const rootBefore = root.record();
		const child = harness();
		child.start("fork", `/tmp/${root.id}.jsonl`);
		assert.equal(child.record().sessionId, root.record().sessionId);

		writeFileSync(join(dir, "session-rollover.config.json"), JSON.stringify({ globalEnabled: true }));
		const restarted = harness(child.id);
		restarted.start("resume", `/tmp/${root.id}.jsonl`);
		const detached = restarted.record();
		assert.notEqual(detached.sessionId, root.record().sessionId);
		assert.equal(detached.sessionId, detached.threadId);
		assert.equal(detached.parentThreadId, undefined);
		assert.deepEqual(root.record(), rootBefore, "the parent keeps its identity");

		// A resume must not rotate again.
		const again = harness(child.id);
		again.start("resume", `/tmp/${root.id}.jsonl`);
		assert.deepEqual(withoutTimestamp(again.record()), withoutTimestamp(detached));
	}, { globalEnabled: false });
});

test("turning the switch on detaches a live inherited conversation without touching its config", async () => {
	await isolated(async () => {
		const root = harness();
		root.start();
		const child = harness();
		child.start("fork", `/tmp/${root.id}.jsonl`);
		const before = child.headers()["session-id"];
		assert.equal(before, root.record().sessionId);

		child.toggle(true, false);
		assert.equal(child.record().sessionId, before, "a session-only switch cannot detach its own manager");
		assert.equal(child.headers()["session-id"], before);
		child.toggle(true);
		const detached = child.record();
		assert.notEqual(detached.sessionId, root.record().sessionId);
		assert.equal(detached.parentThreadId, undefined);
		assert.equal(child.headers()["session-id"], detached.sessionId, "live requests use the new identity");
		assert.equal(child.headers()["thread-id"], detached.sessionId);
		assert.equal(child.headers()["x-codex-parent-thread-id"], null, "parent header removed");
		assert.ok(child.notices.some((n) => /independent identity/.test(n.text)));

		// Turning it off again never re-attaches.
		child.toggle(false);
		assert.deepEqual(withoutTimestamp(child.record()), withoutTimestamp(detached));
		assert.equal(child.headers()["session-id"], detached.sessionId);
	});
});

test("an already independent conversation is never rotated by the switch", async () => {
	await isolated(async () => {
		const root = harness();
		root.start();
		const before = root.record();
		root.toggle(true);
		assert.deepEqual(withoutTimestamp(root.record()), withoutTimestamp(before));
		assert.ok(!root.notices.some((n) => /independent identity/.test(n.text)), "no detachment notice");
	}, { globalEnabled: true });
});

test("a session-only switch from another session never detaches this conversation", async () => {
	await isolated(async () => {
		const root = harness();
		root.start();
		const child = harness();
		child.start("fork", `/tmp/${root.id}.jsonl`);
		const before = child.record();
		// session-rollover keys its toggle by sessionManager object.
		root.toggle(true, false);
		assert.deepEqual(withoutTimestamp(child.record()), withoutTimestamp(before), "only the manager that was toggled may detach");
	});
});
