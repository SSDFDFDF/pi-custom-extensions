import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import clientMimic from "./index.ts";
import { DEFAULT_PROFILES, loadConfig, saveConfig } from "./config.ts";
import { identityStorePath, uuidV7 } from "./codex-identity.ts";
import { resolveRewriteService } from "./rewrite-service.ts";
import { loadSessionConfig, sessionConfigPath } from "./session-config.ts";

async function isolated(run: (dir: string) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "mimic-isolation-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	const originalFetch = globalThis.fetch;
	process.env.PI_CODING_AGENT_DIR = dir;
	globalThis.fetch = (async () => new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 })) as typeof fetch;
	writeFileSync(join(dir, "client-mimic.config.json"), JSON.stringify({ active: "off", systemPrompt: { mode: "off" } }));
	try { await run(dir); }
	finally {
		globalThis.fetch = originalFetch;
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

function instance(id = uuidV7(), flag?: string) {
	const handlers = new Map<string, any>();
	const commands = new Map<string, any>();
	const notices: Array<{ text: string; level: string }> = [];
	let idle = true;
	let queued = false;
	let parent: string | undefined;
	const ctx = {
		hasUI: true,
		ui: { notify: (text: string, level: string) => notices.push({ text, level }), setStatus() {} },
		sessionManager: { getSessionId: () => id, getHeader: () => ({ parentSession: parent }) },
		isIdle: () => idle,
		hasPendingMessages: () => queued,
	};
	clientMimic({
		registerFlag() {}, getFlag: () => flag,
		on: (event: string, handler: any) => handlers.set(event, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerProvider() {},
	} as unknown as ExtensionAPI);
	return {
		id, notices,
		start(reason = "startup", parentFile?: string, previousSessionFile = parentFile) {
			parent = parentFile;
			handlers.get("session_start")({ reason, previousSessionFile }, ctx);
		},
		stop() { handlers.get("session_shutdown")({}, ctx); },
		command(args: string) { return commands.get("mimic").handler(args, ctx); },
		busy(value: boolean, pending = false) { idle = !value; queued = pending; },
		headers() { const headers: Record<string, string | null> = {}; handlers.get("before_provider_headers")({ headers }, ctx); return headers; },
		body(payload: Record<string, unknown>) { return handlers.get("before_provider_request")({ payload }, ctx) ?? payload; },
		prompt(prompt: string) { return handlers.get("before_agent_start")({ systemPrompt: prompt }, ctx)?.systemPrompt ?? prompt; },
		config: () => loadSessionConfig(id)!,
	};
}

test("A Codex / B Claude remain independent across fresh-factory reload, restart and resume", async () => {
	await isolated(async (dir) => {
		const global = readFileSync(join(dir, "client-mimic.config.json"), "utf8");
		const a = instance(); a.start(); await a.command("use codex");
		const b = instance(); b.start(); await b.command("use claude-code");
		assert.match(a.headers()["User-Agent"]!, /^codex_cli_rs\//);
		assert.match(b.headers()["User-Agent"]!, /^claude-cli\//);
		await a.command("status");
		assert.match(a.notices.at(-1)!.text, /scope: current session/);
		assert.match(a.notices.at(-1)!.text, /active: codex/);
		await b.command("prompt claude-code neutral");
		await b.command("prompt neutral");
		await b.command("update all");
		assert.equal(b.config().profiles.codex.version, "9.9.9");
		assert.notEqual(a.config().profiles.codex.version, "9.9.9");
		assert.equal(a.config().systemPrompt.mode, "off");
		assert.equal(a.config().profiles["claude-code"].systemPrompt.mode, "inherit");
		assert.equal(readFileSync(join(dir, "client-mimic.config.json"), "utf8"), global);
		a.stop(); b.stop();
		for (const reason of ["reload", "resume", "startup"]) {
			const restoredA = instance(a.id); restoredA.start(reason);
			const restoredB = instance(b.id); restoredB.start(reason);
			assert.match(restoredA.headers()["User-Agent"]!, /^codex_cli_rs\//);
			assert.match(restoredB.headers()["User-Agent"]!, /^claude-cli\//);
			assert.notEqual(restoredA.config().profiles.codex.version, "9.9.9");
			assert.equal(restoredB.config().profiles.codex.version, "9.9.9");
			restoredA.stop(); restoredB.stop();
		}
	});
});

test("explicit defaults only seed new sessions; reset-config adopts defaults without resetting IDs", async () => {
	await isolated(async () => {
		const a = instance(); a.start(); await a.command("use codex");
		const beforeIds = a.headers()["session-id"];
		await a.command("defaults use claude-code");
		await a.command("defaults prompt neutral");
		assert.equal(a.config().active, "codex");
		assert.equal(a.config().systemPrompt.mode, "off");
		assert.equal(loadConfig().active, "claude-code");
		const b = instance(); b.start("new");
		assert.equal(b.config().active, "claude-code");
		await a.command("reset-config");
		assert.equal(a.config().active, "claude-code");
		await a.command("use codex");
		assert.equal(a.headers()["session-id"], beforeIds);
		await a.command("defaults reset");
		assert.equal(loadConfig().active, "off");
		assert.equal(a.config().active, "codex");
		assert.equal(b.config().active, "claude-code");
		a.stop(); b.stop();
	});
});

const codexPromptPath = fileURLToPath(new URL("./prompts/codex.md", import.meta.url));

function promptLine(report: string) {
	return report.split("\n").find((line) => line.startsWith("system prompt: "));
}

test("invalid prompt files in global profiles and fallback survive seeding without replacing the prompt", async () => {
	await isolated(async (dir) => {
		for (const file of [42, null, "", "   "]) {
			const systemPrompt = { mode: "file", file };
			for (const config of [{ profiles: { codex: { systemPrompt } } }, { systemPrompt }]) {
				writeFileSync(join(dir, "client-mimic.config.json"), JSON.stringify({ active: "codex", ...config }));
				const a = instance(); a.start();
				assert.equal(a.prompt("base"), "base");
				assert.equal(a.notices.at(-1)!.level, "warning");
				assert.match(a.notices.at(-1)!.text, /invalid systemPrompt\.file.*non-empty.*unchanged/);
				a.stop();
			}
		}
	});
});

test("pathless file prompts use the installed extension, not the agent directory", async () => {
	await isolated(async (dir) => {
		const codex = readFileSync(codexPromptPath, "utf8");
		const claude = readFileSync(new URL("./prompts/claude-code.md", import.meta.url), "utf8");
		const a = instance(); a.start();
		await a.command("defaults prompt codex file");
		await a.command("defaults use codex");
		assert.deepEqual(loadConfig().profiles.codex.systemPrompt, { mode: "file", apply: "replace" });
		assert.equal(a.prompt("base"), "base");
		const b = instance(); b.start("new");
		assert.equal(b.prompt("base"), codex);
		await b.command("prompt");
		assert.equal(promptLine(b.notices.at(-1)!.text), `system prompt: global=off | effective=file (replace: bundled ${codexPromptPath})`);
		await b.command(`prompt codex file ${codexPromptPath}`);
		await b.command("status");
		assert.equal(promptLine(b.notices.at(-1)!.text), `system prompt: global=off | effective=file (replace: ${codexPromptPath})`);

		await a.command("use codex-lite");
		await a.command("prompt codex-lite file");
		assert.equal(a.prompt("base"), codex);
		await a.command("use claude-code");
		await a.command("prompt claude-code file");
		assert.equal(a.prompt("base"), claude);
		writeFileSync(join(dir, "My Prompt.md"), "custom");
		await a.command("prompt claude-code file My Prompt.md");
		assert.equal(a.prompt("base"), "custom");
		await a.command("prompt claude-code file");
		assert.equal(a.prompt("base"), claude);
		a.stop(); b.stop();
	});
});

test("a pathless file spec from JSON respects apply and the launch profile", async () => {
	await isolated(async (dir) => {
		writeFileSync(join(dir, "client-mimic.config.json"), JSON.stringify({
			active: "claude-code",
			profiles: { codex: { systemPrompt: { mode: "file", apply: "append" } } },
		}));
		const a = instance(undefined, "codex"); a.start();
		const codex = readFileSync(codexPromptPath, "utf8");
		assert.equal(a.prompt("base"), "base\n\n" + codex.trimStart());
		await a.command("status");
		assert.equal(promptLine(a.notices.at(-1)!.text), `system prompt: global=neutral | effective=file (append: bundled ${codexPromptPath})`);
		assert.equal(a.config().active, "claude-code");
		await a.command("prompt codex file missing.md");
		assert.equal(a.prompt("base"), "base");
		assert.match(a.notices.at(-1)!.text, /missing.md/);
		await a.command("prompt codex file");
		assert.deepEqual(a.config().profiles.codex.systemPrompt, { mode: "file", apply: "append" });
		assert.equal(a.prompt("base"), "base\n\n" + codex.trimStart());
		await a.command("prompt antigravity file");
		assert.equal(a.notices.at(-1)!.level, "error");
		assert.equal(a.config().profiles.antigravity.systemPrompt.mode, "inherit");
		a.stop();
	});
});

test("fork copies a custom-named parent's saved config once and ordinary /new uses defaults", async () => {
	await isolated(async (dir) => {
		const a = instance("custom-parent-id", "codex"); a.start();
		await a.command("use claude-code");
		const parentFile = join(dir, "custom-transcript-name.jsonl");
		writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: a.id })}\n`);
		const child = instance(undefined, "codex"); child.start("fork", parentFile);
		assert.match(child.headers()["User-Agent"]!, /^claude-cli\//);
		assert.equal(child.config().active, "claude-code");
		await child.command("use codex-lite");
		assert.equal(a.config().active, "claude-code");
		const startupFork = instance(); startupFork.start("startup", parentFile);
		assert.equal(startupFork.config().active, "claude-code");
		const fresh = instance(undefined, "codex"); fresh.start("new", undefined, parentFile);
		assert.equal(fresh.config().active, "off");
		assert.deepEqual(fresh.headers(), {});
		a.stop(); child.stop(); startupFork.stop(); fresh.stop();
	});
});

test("startup flag is temporary and explicit session profile changes take effect immediately", async () => {
	await isolated(async () => {
		const saved = instance(); saved.start(); await saved.command("use claude-code"); saved.stop();
		const override = instance(saved.id, "codex"); override.start();
		assert.match(override.headers()["User-Agent"]!, /^codex_cli_rs\//);
		assert.equal(override.config().active, "claude-code");
		await override.command("status");
		assert.match(override.notices.at(-1)!.text, /\nactive: codex\n/);
		assert.match(override.notices.at(-1)!.text, /launch override: --mimic codex \(saved active: claude-code\)/);
		override.stop();
		for (const reason of ["reload", "resume"]) {
			const restored = instance(saved.id, "off"); restored.start(reason);
			assert.match(restored.headers()["User-Agent"]!, /^claude-cli\//);
			restored.stop();
		}
		override.start(); await override.command("use claude-code");
		assert.match(override.headers()["User-Agent"]!, /^claude-cli\//);
		override.stop();
		override.start(); await override.command("reset-config");
		assert.equal(override.config().active, "off");
		assert.deepEqual(override.headers(), {});
		override.stop();
	});
});

test("turn and compaction snapshots keep matching headers and body while sessions change settings", async () => {
	await isolated(async () => {
		saveConfig((latest) => ({ profiles: { ...latest.profiles, codex: {
			...latest.profiles.codex,
			headers: { ...DEFAULT_PROFILES.codex.headers, "X-Turn": "{turn_id}" },
		} } }));
		const a = instance(); a.start(); await a.command("use codex");
		const b = instance(); b.start(); await b.command("use claude-code");
		const headersA = a.headers();
		const headersB = b.headers();
		const model = { provider: "fixture", api: "fixture", id: "fixture" };
		const serviceA = resolveRewriteService(a.id)!;
		assert.equal(serviceA.activeProfile(), "codex");
		assert.equal(resolveRewriteService(b.id)?.activeProfile(), "claude-code");
		const compact = serviceA.snapshot!();
		const compactHeaders: Record<string, string | null> = {};
		compact.rewriteHeaders(compactHeaders, model);
		assert.notEqual(compactHeaders["X-Turn"], headersA["X-Turn"]);

		await a.command("use claude-code");
		const bodyA = a.body({}) as { metadata: { turn_id: string; session_id: string } };
		const bodyB = b.body({}) as { metadata: { user_id: string } };
		assert.equal(bodyA.metadata.turn_id, headersA["X-Turn"]);
		assert.equal(bodyA.metadata.session_id, headersA["session-id"]);
		assert.equal(JSON.parse(bodyB.metadata.user_id).session_id, headersB["X-Claude-Code-Session-Id"]);
		const compactBody = compact.patchPayload({}, model).payload as typeof bodyA;
		assert.equal(compactBody.metadata.turn_id, compactHeaders["X-Turn"]);
		assert.equal(compactBody.metadata.session_id, compactHeaders["session-id"]);
		assert.match(a.headers()["User-Agent"]!, /^claude-cli\//);
		a.stop();
		assert.equal(resolveRewriteService(a.id), undefined);
		assert.equal(resolveRewriteService(b.id)?.activeProfile(), "claude-code");
		b.stop();
	});
});

test("reset IDs changes only A's identities, not its config, B, or the global template", async () => {
	await isolated(async () => {
		const a = instance(); a.start(); await a.command("use codex");
		const aConfig = a.config();
		const b = instance(); b.start(); await b.command("use claude-code");
		const bConfig = b.config(); const bHeaders = b.headers(); const defaults = loadConfig();
		await a.command("reset-ids");
		assert.deepEqual(a.config(), aConfig);
		assert.equal(a.headers()["session-id"] !== undefined, true);
		assert.deepEqual(b.config(), bConfig);
		assert.deepEqual(b.headers(), bHeaders);
		assert.deepEqual(loadConfig(), defaults);
		a.stop(); b.stop();
	});
});

test("busy/queued and failed config writes leave runtime selection and stored settings unchanged", async () => {
	await isolated(async () => {
		const a = instance(); a.start(); await a.command("use codex");
		const before = a.config();
		for (const command of ["use claude-code", "off", "prompt neutral", "update all", "reset-config"]) {
			a.busy(true); await a.command(command);
			assert.equal(a.notices.at(-1)!.level, "warning");
			assert.deepEqual(a.config(), before);
			a.busy(false, true); await a.command(command);
			assert.equal(a.notices.at(-1)!.level, "warning");
			assert.deepEqual(a.config(), before);
		}
		a.busy(false);
		const lock = `${sessionConfigPath(a.id)}.lock`;
		const identityFile = readFileSync(identityStorePath(), "utf8");
		writeFileSync(lock, "held");
		await a.command("use claude-code");
		assert.equal(a.notices.at(-1)!.level, "error");
		await a.command("reset-ids");
		assert.equal(a.notices.at(-1)!.level, "error");
		assert.match(a.notices.at(-1)!.text, /IDs unchanged/);
		assert.equal(readFileSync(identityStorePath(), "utf8"), identityFile);
		assert.deepEqual(a.config(), before);
		assert.match(a.headers()["User-Agent"]!, /^codex_cli_rs\//);
		rmSync(lock); a.stop();
	});
});

test("same-session patch commands preserve another owner's latest edits", async () => {
	await isolated(async () => {
		const a = instance(); a.start();
		const otherOwner = instance(a.id); otherOwner.start("resume");
		await a.command("prompt codex file /tmp/One.md");
		await otherOwner.command("use claude-code");
		await a.command("prompt claude-code off");
		assert.equal(a.config().active, "claude-code");
		assert.equal(a.config().profiles.codex.systemPrompt.file, "/tmp/One.md");
		assert.equal(a.config().profiles["claude-code"].systemPrompt.mode, "off");
		a.stop(); otherOwner.stop();
	});
});

test("registry refresh commits only version fields, preserving concurrent same-session configuration edits", async () => {
	await isolated(async () => {
		const a = instance(); a.start(); await a.command("use codex");
		const otherOwner = instance(a.id); otherOwner.start("resume");
		let release!: () => void; let entered!: () => void;
		const started = new Promise<void>((resolve) => { entered = resolve; });
		const hold = new Promise<void>((resolve) => { release = resolve; });
		globalThis.fetch = (async () => { entered(); await hold; return new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 }); }) as typeof fetch;
		const update = a.command("update codex"); await started;
		await a.command("use off");
		assert.equal(a.notices.at(-1)!.level, "warning", "pending update is serialized within its runtime");
		await otherOwner.command("use claude-code");
		await otherOwner.command("prompt codex neutral");
		release(); await update;
		assert.equal(a.config().active, "claude-code");
		assert.equal(a.config().profiles.codex.systemPrompt.mode, "neutral");
		assert.equal(a.config().profiles.codex.version, "9.9.9");
		a.stop(); otherOwner.stop();
	});
});

test("defaults updates do not change existing session version snapshots", async () => {
	await isolated(async () => {
		const a = instance(); a.start(); const before = a.config();
		await a.command("defaults update codex");
		assert.equal(loadConfig().profiles.codex.version, "9.9.9");
		assert.deepEqual(a.config(), before);
		const b = instance(); b.start("new");
		assert.equal(b.config().profiles.codex.version, "9.9.9");
		a.stop(); b.stop();
	});
});
