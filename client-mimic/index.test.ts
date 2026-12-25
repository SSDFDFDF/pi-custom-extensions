import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import clientMimic from "./index.ts";
import { uuidV7 } from "./codex-identity.ts";

function loadHandlers(config: Record<string, unknown>) {
	const dir = mkdtempSync(join(tmpdir(), "client-mimic-hook-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(join(dir, "client-mimic.config.json"), `${JSON.stringify(config, null, 2)}\n`);
	const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const commands = new Map<string, any>();
	const pi = {
		registerFlag() {},
		registerCommand(name: string, command: any) { commands.set(name, command); },
		getFlag() { return undefined; },
		on(event: string, handler: (event: any, ctx: any) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
	} as unknown as ExtensionAPI;
	clientMimic(pi);
	const ctx = {
		hasUI: false,
		sessionManager: { getSessionId: () => uuidV7(), getHeader: () => ({}) },
	};
	const id = uuidV7();
	ctx.sessionManager.getSessionId = () => id;
	handlers.get("session_start")?.[0]({ reason: "startup" }, ctx);
	return {
		handlers,
		commands,
		cleanup() {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("mimic help loads and describes selective ID reset without executing it", async () => {
	const { commands, cleanup } = loadHandlers({ active: "off" });
	try {
		const notifications: Array<{ text: string; level: string }> = [];
		await commands.get("mimic").handler("help", {
			ui: { notify(text: string, level: string) { notifications.push({ text, level }); } },
		});
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0].level, "info");
		assert.match(notifications[0].text, /\/mimic reset-ids \[id \.\.\.\]\s+reset selected conversation IDs only/);
		assert.match(notifications[0].text, /antigravity/);
		assert.match(notifications[0].text, /config and profile selection are preserved/);
	} finally {
		cleanup();
	}
});

test("antigravity profile only changes request headers", () => {
	const { handlers, cleanup } = loadHandlers({ enabled: true, active: "antigravity", systemPrompt: { mode: "off" } });
	try {
		const headers: Record<string, string | null> = { "User-Agent": "pi/test", "X-Other": "keep" };
		handlers.get("before_provider_headers")?.[0]({ headers }, {});
		assert.match(headers["User-Agent"] ?? "", /^antigravity\/cli\/1\.5\.23 /);
		assert.equal(headers["X-Other"], "keep");

		const payload = { model: "m", input: [{ role: "user", content: "hello" }], custom: true };
		assert.equal(handlers.get("before_provider_request")?.[0]({ payload }, {}), undefined);
		assert.deepEqual(payload, { model: "m", input: [{ role: "user", content: "hello" }], custom: true });
	} finally {
		cleanup();
	}
});

test("Claude Code uses its bundled SDK version in the Stainless header", () => {
	const { handlers, cleanup } = loadHandlers({ active: "claude-code" });
	try {
		const headers: Record<string, string | null> = {};
		handlers.get("before_provider_headers")?.[0]({ headers }, {});
		assert.equal(headers["User-Agent"], "claude-cli/2.1.335 (external, cli)");
		assert.equal(headers["X-Stainless-Package-Version"], "0.128.0");
	} finally {
		cleanup();
	}
});

test("codex-lite leaves non-Responses request bodies untouched", () => {
	const { handlers, cleanup } = loadHandlers({ enabled: true, active: "codex-lite", systemPrompt: { mode: "off" } });
	try {
		const rewrite = handlers.get("before_provider_request")?.[0];
		assert.ok(rewrite);

		const anthropicPayload = {
			model: "claude-opus-4-1",
			messages: [{ role: "user", content: "hello" }],
			max_tokens: 1024,
		};
		assert.equal(rewrite({ payload: anthropicPayload }, {}), undefined);
		assert.deepEqual(anthropicPayload, {
			model: "claude-opus-4-1",
			messages: [{ role: "user", content: "hello" }],
			max_tokens: 1024,
		});

		const responsesResult = rewrite({ payload: { input: [], tools: [] } }, {}) as Record<string, unknown>;
		assert.equal(typeof responsesResult.prompt_cache_key, "string");
		assert.ok(responsesResult.client_metadata);
		assert.equal("tools" in responsesResult, false);
	} finally {
		cleanup();
	}
});
