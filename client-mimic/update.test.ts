import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.ts";
import { updateVersions } from "./update.ts";

test("update all only queries npm-backed profiles", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mimic-update-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousFetch = globalThis.fetch;
	process.env.PI_CODING_AGENT_DIR = dir;
	const requested: string[] = [];
	globalThis.fetch = (async (url: string | URL | Request) => {
		requested.push(String(url));
		const version = String(url).includes("@openai/codex") ? "0.173.0" : "2.1.335";
		return new Response(JSON.stringify({ version }), { status: 200 });
	}) as typeof fetch;
	try {
		const results = await updateVersions(loadConfig(), "all");
		assert.deepEqual(results.map((result: { key: string }) => result.key), ["codex", "codex-lite", "claude-code"]);
		assert.equal(requested.length, 3);
		assert.ok(requested.every((url) => !url.includes("antigravity")));
	} finally {
		globalThis.fetch = previousFetch;
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("explicit update of Antigravity reports that it has no npm package", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mimic-update-manual-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const results = await updateVersions(loadConfig(), "antigravity");
		assert.equal(results.length, 1);
		assert.match(results[0].error ?? "", /no npmPackage configured/);
	} finally {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	}
});
