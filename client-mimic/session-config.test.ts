import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG, defaultConfigPath, loadConfig, normalizeConfig, type MimicConfig } from "./config.ts";
import { atomicWriteFile, tryAcquireFileLock } from "./fs-util.ts";
import {
	initializeSessionConfig,
	loadSessionConfig,
	loadSessionConfigSnapshot,
	replaceSessionConfig,
	saveSessionConfig,
	sessionConfigPath,
} from "./session-config.ts";

function withAgentDir<T>(run: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "mimic-session-config-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		return run(dir);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

function seedGlobal(patch: Partial<MimicConfig> = {}): MimicConfig {
	const config = normalizeConfig(patch);
	writeFileSync(defaultConfigPath(), `${JSON.stringify(config, null, 2)}\n`);
	return config;
}

function readRecord(id: string): Record<string, unknown> {
	return JSON.parse(readFileSync(sessionConfigPath(id), "utf8"));
}

function writeRecord(id: string, record: unknown): void {
	atomicWriteFile(sessionConfigPath(id), `${JSON.stringify(record)}\n`);
}

test("new sessions persist the full normalized global seed without changing defaults", () => withAgentDir(() => {
	const builtinsBefore = JSON.stringify(DEFAULT_CONFIG);
	const global = seedGlobal({
		enabled: false,
		active: "claude-code",
		systemPrompt: { mode: "file", file: "prompts/test.md", apply: "prepend" },
		wrapProviders: ["proxy"],
	});
	global.profiles.codex.version = "seed-version";
	global.profiles.codex.headers["X-Seed"] = "{session_id}";
	global.profiles.codex.bodyPatch = { metadata: { nested: ["one", "two"] } };
	global.profiles.custom = { ...structuredClone(global.profiles.codex), label: "Custom seed" };
	writeFileSync(defaultConfigPath(), `${JSON.stringify(global, null, 2)}\n`);
	const globalBefore = readFileSync(defaultConfigPath(), "utf8");

	assert.equal(loadSessionConfig("new"), undefined);
	assert.equal(existsSync(sessionConfigPath("new")), false);
	const config = initializeSessionConfig("new");
	assert.deepEqual(config, global);
	assert.deepEqual(readRecord("new"), { schemaVersion: 1, piSessionId: "new", config: global, revision: 1 });
	assert.deepEqual(loadSessionConfig("new"), global);
	assert.equal(readFileSync(defaultConfigPath(), "utf8"), globalBefore);
	assert.equal(JSON.stringify(DEFAULT_CONFIG), builtinsBefore);
	if (process.platform !== "win32") assert.equal(statSync(sessionConfigPath("new")).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(dirname(sessionConfigPath("new"))), [basename(sessionConfigPath("new"))]);
}));

test("global loadConfig defaults seed sessions when the template is absent", () => withAgentDir(() => {
	assert.deepEqual(initializeSessionConfig("default"), normalizeConfig(undefined));
	assert.equal(existsSync(defaultConfigPath()), false);
}));

test("reload restores saved sessions despite changed or invalid global config", () => withAgentDir(() => {
	seedGlobal({ active: "codex" });
	initializeSessionConfig("restored");
	const saved = saveSessionConfig("restored", {
		enabled: false,
		systemPrompt: { mode: "off" },
		wrapProviders: ["old-session-provider"],
	});
	const sessionBefore = readFileSync(sessionConfigPath("restored"), "utf8");
	seedGlobal({ active: "antigravity", enabled: true, systemPrompt: { mode: "neutral" } });
	assert.deepEqual(loadSessionConfig("restored"), saved);
	assert.deepEqual(initializeSessionConfig("restored"), saved);
	assert.equal(readFileSync(sessionConfigPath("restored"), "utf8"), sessionBefore);
	writeFileSync(defaultConfigPath(), "{bad global json");
	assert.deepEqual(initializeSessionConfig("restored"), saved);
	assert.deepEqual(saveSessionConfig("restored", { active: "claude-code" }), { ...saved, active: "claude-code" });

	// Existing reads do not even attempt to read the global template.
	rmSync(defaultConfigPath());
	mkdirSync(defaultConfigPath());
	assert.deepEqual(initializeSessionConfig("restored"), loadSessionConfig("restored"));
}));

test("sessions remain independent and patch/replace never write global defaults or identities", () => withAgentDir((dir) => {
	const builtinsBefore = JSON.stringify(DEFAULT_CONFIG);
	seedGlobal({ active: "codex" });
	const globalBefore = readFileSync(defaultConfigPath(), "utf8");
	const identityPath = join(dir, "client-mimic.sessions.json");
	writeFileSync(identityPath, "identity sentinel\n");
	const initial = initializeSessionConfig("a");
	initializeSessionConfig("b");

	const custom = structuredClone(initial);
	custom.active = "custom";
	custom.enabled = false;
	custom.profiles.custom = { ...structuredClone(initial.profiles.codex), label: "Session custom" };
	custom.profiles.codex.version = "session-only-version";
	const replaced = replaceSessionConfig("a", custom);
	assert.deepEqual(replaced, custom);
	assert.deepEqual(loadSessionConfig("b"), initial);
	assert.equal(loadSessionConfigSnapshot("a")?.revision, 2);
	assert.equal(loadSessionConfigSnapshot("b")?.revision, 1);
	assert.equal(readFileSync(defaultConfigPath(), "utf8"), globalBefore);
	assert.equal(readFileSync(identityPath, "utf8"), "identity sentinel\n");
	assert.equal(JSON.stringify(DEFAULT_CONFIG), builtinsBefore);

	// An explicit built-in replacement clears custom profiles in this session only.
	replaceSessionConfig("a", normalizeConfig(undefined));
	assert.equal(loadSessionConfig("a")?.profiles.custom, undefined);
	assert.deepEqual(loadSessionConfig("b"), initial);
	assert.equal(readFileSync(defaultConfigPath(), "utf8"), globalBefore);
}));

test("fork clones the parent's committed snapshot once, deeply and independently", () => withAgentDir(() => {
	seedGlobal({ active: "codex" });
	initializeSessionConfig("parent");
	const parent = saveSessionConfig("parent", (latest) => ({
		enabled: false,
		systemPrompt: { mode: "off" },
		wrapProviders: ["parent-provider"],
		profiles: {
			...latest.profiles,
			codex: { ...latest.profiles.codex, bodyPatch: { metadata: { original: true } }, version: "parent-v1" },
		},
	}));
	seedGlobal({ active: "antigravity" });
	const child = initializeSessionConfig("child", "parent");
	assert.deepEqual(child, parent);
	assert.equal(loadSessionConfigSnapshot("child")?.revision, 1);
	(child.profiles.codex.bodyPatch.metadata as Record<string, unknown>).original = false;
	child.wrapProviders.push("not-saved");
	assert.deepEqual(loadSessionConfig("parent"), parent);
	assert.deepEqual(loadSessionConfig("child"), parent);

	saveSessionConfig("parent", { active: "claude-code" });
	writeRecord("parent", { schemaVersion: 99 });
	assert.deepEqual(initializeSessionConfig("child", "parent", { active: "antigravity" }), parent);
	assert.equal(loadSessionConfigSnapshot("child")?.revision, 1);
}));

test("missing and self parents use globals without creating a parent record", () => withAgentDir(() => {
	const global = seedGlobal({ active: "claude-code" });
	assert.deepEqual(initializeSessionConfig("orphan", "missing-parent"), global);
	assert.equal(loadSessionConfig("missing-parent"), undefined);
	assert.deepEqual(initializeSessionConfig("self", "self"), global);
}));

test("a malformed parent fails a new fork rather than falling back to globals", () => withAgentDir(() => {
	seedGlobal({ active: "codex" });
	writeRecord("broken-parent", { schemaVersion: 1, piSessionId: "broken-parent", config: null });
	assert.throws(() => initializeSessionConfig("new-child", "broken-parent"), /Invalid client-mimic session config/);
	assert.equal(loadSessionConfig("new-child"), undefined);
	assert.equal(existsSync(`${sessionConfigPath("new-child")}.lock`), false);
}));

test("initial seed patch applies only on creation, including a parent clone", () => withAgentDir(() => {
	const global = seedGlobal({ active: "codex" });
	const first = initializeSessionConfig("flagged", undefined, { active: "claude-code", enabled: false });
	assert.deepEqual(first, { ...global, active: "claude-code", enabled: false });
	assert.deepEqual(initializeSessionConfig("flagged", undefined, { active: "antigravity" }), first);
	const fork = initializeSessionConfig("flagged-fork", "flagged", { active: "codex-lite" });
	assert.deepEqual(fork, { ...first, active: "codex-lite" });
	assert.deepEqual(loadConfig(), global);
}));

test("arbitrary session IDs use distinct safe SHA-256 path components", () => withAgentDir((dir) => {
	const ids = ["", "../escape", "../../escape", "/absolute/session", "C:\\windows\\session", "a/b", "a_b", "π/你好\u0000\n", "x".repeat(10000)];
	const paths = ids.map(sessionConfigPath);
	assert.equal(new Set(paths).size, ids.length);
	for (const [index, id] of ids.entries()) {
		const path = paths[index];
		assert.equal(dirname(path), join(dir, "client-mimic", "session-configs"));
		assert.match(basename(path), /^[a-f0-9]{64}\.json$/);
		assert.equal(basename(path), `${createHash("sha256").update(id).digest("hex")}.json`);
		initializeSessionConfig(id);
		assert.equal(loadSessionConfigSnapshot(id)?.piSessionId, id);
	}
}));

test("session configs are not evicted at the identity store's 200-entry cap", () => withAgentDir(() => {
	for (let index = 0; index < 205; index++) {
		replaceSessionConfig(`session-${index}`, normalizeConfig({ enabled: index !== 0 }));
	}
	assert.equal(readdirSync(dirname(sessionConfigPath("session-0"))).length, 205);
	assert.equal(loadSessionConfig("session-0")?.enabled, false);
	assert.equal(loadSessionConfig("session-204")?.enabled, true);
	assert.equal(existsSync(defaultConfigPath()), false);
}));

test("malformed or mismatched records fail all reads and mutations without replacing data", () => withAgentDir(() => {
	seedGlobal({ active: "codex" });
	const config = normalizeConfig(undefined);
	const valid = { schemaVersion: 1, piSessionId: "bad", config, revision: 1 };
	const cases: unknown[] = [
		null,
		[],
		{},
		{ ...valid, schemaVersion: 2 },
		{ ...valid, schemaVersion: "1" },
		{ ...valid, piSessionId: "other-session" },
		{ ...valid, piSessionId: null },
		{ ...valid, revision: -1 },
		{ ...valid, revision: 1.5 },
		{ ...valid, revision: "1" },
		{ ...valid, revision: null },
		{ ...valid, revision: Number.MAX_SAFE_INTEGER + 1 },
		{ ...valid, config: null },
		{ ...valid, config: [] },
		{ ...valid, config: {} },
		{ ...valid, config: { ...config, enabled: "false" } },
		{ ...valid, config: { ...config, active: "missing-profile" } },
		{ ...valid, config: { ...config, systemPrompt: { mode: "invalid" } } },
		{ ...valid, config: { ...config, profiles: [] } },
		{ ...valid, config: { ...config, profiles: { ...config.profiles, broken: null } } },
		{ ...valid, config: { ...config, profiles: { ...config.profiles, broken: {} } } },
		{ ...valid, config: { ...config, profiles: { ...config.profiles, codex: { ...config.profiles.codex, headers: { bad: 1 } } } } },
		{ ...valid, config: { ...config, wrapProviders: "proxy" } },
	];
	for (const record of cases) {
		writeRecord("bad", record);
		const before = readFileSync(sessionConfigPath("bad"), "utf8");
		assert.throws(() => loadSessionConfig("bad"), /Invalid client-mimic session config/);
		assert.throws(() => loadSessionConfigSnapshot("bad"), /Invalid client-mimic session config/);
		assert.throws(() => initializeSessionConfig("bad"), /Invalid client-mimic session config/);
		assert.throws(() => saveSessionConfig("bad", { enabled: false }), /Invalid client-mimic session config/);
		assert.throws(() => replaceSessionConfig("bad", config), /Invalid client-mimic session config/);
		assert.equal(readFileSync(sessionConfigPath("bad"), "utf8"), before);
		assert.equal(existsSync(`${sessionConfigPath("bad")}.lock`), false);
	}
	atomicWriteFile(sessionConfigPath("bad"), "{not json\n");
	assert.throws(() => loadSessionConfig("bad"), /Invalid client-mimic session config JSON/);
	assert.throws(() => initializeSessionConfig("bad"), /Invalid client-mimic session config JSON/);
	assert.throws(() => saveSessionConfig("bad", {}), /Invalid client-mimic session config JSON/);
	assert.equal(readFileSync(sessionConfigPath("bad"), "utf8"), "{not json\n");
}));

test("filesystem read errors are not mistaken for missing configs", () => withAgentDir(() => {
	mkdirSync(sessionConfigPath("directory"), { recursive: true });
	assert.throws(() => loadSessionConfig("directory"));
	assert.throws(() => initializeSessionConfig("directory"));
	assert.throws(() => saveSessionConfig("directory", {}));
	assert.ok(statSync(sessionConfigPath("directory")).isDirectory());
}));

test("records without revision load as 0 and writes upgrade monotonically", () => withAgentDir(() => {
	const config = normalizeConfig({ active: "codex-lite" });
	writeRecord("unversioned", { schemaVersion: 1, piSessionId: "unversioned", config });
	const before = readFileSync(sessionConfigPath("unversioned"), "utf8");
	assert.deepEqual(loadSessionConfigSnapshot("unversioned"), { schemaVersion: 1, piSessionId: "unversioned", config, revision: 0 });
	assert.deepEqual(initializeSessionConfig("unversioned"), config);
	assert.equal(readFileSync(sessionConfigPath("unversioned"), "utf8"), before);
	saveSessionConfig("unversioned", { enabled: false }, { expectedRevision: 0 });
	assert.equal(loadSessionConfigSnapshot("unversioned")?.revision, 1);
	replaceSessionConfig("unversioned", config, { expectedRevision: 1 });
	assert.equal(loadSessionConfigSnapshot("unversioned")?.revision, 2);
}));

test("stale expected revisions reject patches and replacements without calling callbacks or changing data", () => withAgentDir(() => {
	initializeSessionConfig("cas");
	const stale = loadSessionConfigSnapshot("cas")!;
	saveSessionConfig("cas", { active: "codex" }, { expectedRevision: stale.revision });
	const before = readFileSync(sessionConfigPath("cas"), "utf8");
	let called = false;
	assert.throws(() => saveSessionConfig("cas", () => {
		called = true;
		return { enabled: false };
	}, { expectedRevision: stale.revision }), /revision conflict/);
	assert.equal(called, false);
	assert.throws(() => replaceSessionConfig("cas", stale.config, { expectedRevision: stale.revision }), /revision conflict/);
	assert.throws(() => saveSessionConfig("cas", {}, { expectedRevision: -1 }), /expectedRevision/);
	assert.equal(readFileSync(sessionConfigPath("cas"), "utf8"), before);
	assert.equal(existsSync(`${sessionConfigPath("cas")}.lock`), false);
	assert.throws(() => saveSessionConfig("missing-cas", {}, { expectedRevision: 1 }), /revision conflict/);
	assert.equal(existsSync(sessionConfigPath("missing-cas")), false);
	saveSessionConfig("missing-cas", { active: "claude-code" }, { expectedRevision: 0 });
	assert.equal(loadSessionConfigSnapshot("missing-cas")?.revision, 1);
}));

test("revision overflow fails without changing data", () => withAgentDir(() => {
	writeRecord("overflow", { schemaVersion: 1, piSessionId: "overflow", config: normalizeConfig(undefined), revision: Number.MAX_SAFE_INTEGER });
	const before = readFileSync(sessionConfigPath("overflow"), "utf8");
	assert.throws(() => saveSessionConfig("overflow", {}), /revision exhausted/);
	assert.equal(readFileSync(sessionConfigPath("overflow"), "utf8"), before);
}));

test("strict lock failure leaves existing and missing sessions unchanged", () => withAgentDir(() => {
	seedGlobal({ active: "codex" });
	const globalBefore = readFileSync(defaultConfigPath(), "utf8");
	const existing = initializeSessionConfig("busy");
	const before = readFileSync(sessionConfigPath("busy"), "utf8");
	const release = tryAcquireFileLock(`${sessionConfigPath("busy")}.lock`)!;
	assert.ok(release);
	try {
		let called = false;
		assert.throws(() => saveSessionConfig("busy", () => {
			called = true;
			return { enabled: false };
		}), /busy/);
		assert.throws(() => replaceSessionConfig("busy", normalizeConfig(undefined)), /busy/);
		assert.equal(called, false);
		assert.equal(readFileSync(sessionConfigPath("busy"), "utf8"), before);
		assert.deepEqual(initializeSessionConfig("busy"), existing);
		assert.equal(existsSync(`${sessionConfigPath("busy")}.lock`), true);
	} finally {
		release();
	}
	const releaseMissing = tryAcquireFileLock(`${sessionConfigPath("busy-new")}.lock`)!;
	assert.ok(releaseMissing);
	try {
		assert.throws(() => initializeSessionConfig("busy-new"), /busy/);
		assert.throws(() => saveSessionConfig("busy-new", { active: "antigravity" }), /busy/);
		assert.throws(() => replaceSessionConfig("busy-new", normalizeConfig(undefined)), /busy/);
		assert.equal(existsSync(sessionConfigPath("busy-new")), false);
	} finally {
		releaseMissing();
	}
	assert.equal(readFileSync(defaultConfigPath(), "utf8"), globalBefore);
}));

test("object patches preserve latest unrelated fields instead of overwriting a stale snapshot", () => withAgentDir(() => {
	seedGlobal({ active: "codex" });
	initializeSessionConfig("latest");
	const stale = loadSessionConfig("latest")!;
	const updated = saveSessionConfig("latest", {
		active: "claude-code",
		systemPrompt: { mode: "off" },
		wrapProviders: ["new-provider"],
	});
	const final = saveSessionConfig("latest", { enabled: !stale.enabled });
	assert.deepEqual(final, { ...updated, enabled: false });
	assert.equal(loadSessionConfigSnapshot("latest")?.revision, 3);
}));

test("callback patches update nested profile versions under lock while preserving unrelated fields", () => withAgentDir(() => {
	initializeSessionConfig("versions");
	const concurrent = saveSessionConfig("versions", (latest) => ({
		active: "claude-code",
		enabled: false,
		systemPrompt: { mode: "file", file: "test.md", apply: "append" },
		wrapProviders: ["proxy"],
		profiles: {
			...latest.profiles,
			codex: { ...latest.profiles.codex, headers: { ...latest.profiles.codex.headers, "X-New": "keep" }, templateVars: { extra: "keep" } },
			custom: { ...latest.profiles.antigravity, label: "Keep custom" },
		},
	}));
	const final = saveSessionConfig("versions", (latest) => {
		assert.ok(existsSync(`${sessionConfigPath("versions")}.lock`));
		assert.deepEqual(latest, concurrent);
		return { profiles: { ...latest.profiles, codex: { ...latest.profiles.codex, version: "new-version" } } };
	});
	assert.deepEqual(final, {
		...concurrent,
		profiles: { ...concurrent.profiles, codex: { ...concurrent.profiles.codex, version: "new-version" } },
	});
	assert.deepEqual(loadSessionConfig("versions"), final);
}));

test("patch creation seeds globals, explicit replacement does not read them, and returned data is detached", () => withAgentDir(() => {
	const seed = seedGlobal({ active: "codex-lite", enabled: false });
	const patched = saveSessionConfig("patch-create", (latest) => {
		assert.deepEqual(latest, seed);
		return { active: "claude-code" };
	});
	assert.deepEqual(patched, { ...seed, active: "claude-code" });
	const replacement = normalizeConfig({ active: "antigravity" });
	replacement.profiles.antigravity.bodyPatch = { nested: { value: "original" } };
	const saved = replaceSessionConfig("replace-create", replacement);
	(replacement.profiles.antigravity.bodyPatch.nested as Record<string, unknown>).value = "input-mutated";
	assert.equal((saved.profiles.antigravity.bodyPatch.nested as Record<string, unknown>).value, "original");
	(saved.profiles.antigravity.bodyPatch.nested as Record<string, unknown>).value = "output-mutated";
	assert.equal((loadSessionConfig("replace-create")!.profiles.antigravity.bodyPatch.nested as Record<string, unknown>).value, "original");
	rmSync(defaultConfigPath());
	mkdirSync(defaultConfigPath());
	assert.equal(replaceSessionConfig("no-global-read", normalizeConfig(undefined)).active, "off");
}));

test("throwing callbacks and unserializable patches leave snapshots unchanged and release the lock", () => withAgentDir(() => {
	initializeSessionConfig("failed-write");
	const before = readFileSync(sessionConfigPath("failed-write"), "utf8");
	assert.throws(() => saveSessionConfig("failed-write", (latest) => {
		latest.profiles.codex.version = "unsaved";
		throw new Error("callback failed");
	}), /callback failed/);
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	assert.throws(() => saveSessionConfig("failed-write", (latest) => ({
		profiles: { ...latest.profiles, codex: { ...latest.profiles.codex, bodyPatch: circular } },
	})), /circular/i);
	assert.equal(readFileSync(sessionConfigPath("failed-write"), "utf8"), before);
	assert.equal(existsSync(`${sessionConfigPath("failed-write")}.lock`), false);
	assert.deepEqual(readdirSync(dirname(sessionConfigPath("failed-write"))), [basename(sessionConfigPath("failed-write"))]);
}));

function runChild(source: string, env: NodeJS.ProcessEnv): Promise<void> {
	return new Promise((resolve, reject) => {
			// Apply the same TypeScript loader as this test process.
		const child = spawn(process.execPath, [...process.execArgv, "--input-type=module", "-e", source], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.on("data", (data) => { output += data; });
		child.stderr.on("data", (data) => { output += data; });
		child.on("error", reject);
		child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Child exited ${code}: ${output}`)));
	});
}

test("concurrent processes apply callback patches to the latest locked record", async () => {
	// Child env is explicit: no global env changes while the processes run.
	const dir = mkdtempSync(join(tmpdir(), "mimic-session-concurrent-"));
	const moduleUrl = new URL("./session-config.ts", import.meta.url).href;
	const env = { ...process.env, PI_CODING_AGENT_DIR: dir };
	try {
		// jiti/register can expose transpiled TypeScript exports via default.
		await runChild(`
			const module = await import(${JSON.stringify(moduleUrl)});
			const { initializeSessionConfig } = module.default ?? module;
			initializeSessionConfig("shared");
		`, env);
		const patch = (key: string) => `
			const module = await import(${JSON.stringify(moduleUrl)});
			const { saveSessionConfig } = module.default ?? module;
			for (let i = 0; i < 8; i++) {
				saveSessionConfig("shared", latest => ({
					profiles: { ...latest.profiles, codex: {
						...latest.profiles.codex,
						templateVars: { ...latest.profiles.codex.templateVars,
							${JSON.stringify(key)}: String(Number(latest.profiles.codex.templateVars[${JSON.stringify(key)}] ?? 0) + 1),
						},
					} },
				}));
			}
		`;
		await Promise.all([runChild(patch("writerA"), env), runChild(patch("writerB"), env)]);
		const key = createHash("sha256").update("shared").digest("hex");
		const path = join(dir, "client-mimic", "session-configs", `${key}.json`);
		const record = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(record.config.profiles.codex.templateVars, { writerA: "8", writerB: "8" });
		assert.equal(record.revision, 17);
		assert.equal(existsSync(`${path}.lock`), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
