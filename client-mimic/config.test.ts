import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_PROFILES, normalizeConfig, resolveTemplate } from "./config.ts";
import { rewriteHeaders } from "./headers.ts";
import { effectiveSpec } from "./system-prompt.ts";

test("two-argument effectiveSpec resolves the supplied profile, not the active one", () => {
	const cfg = normalizeConfig({ active: "codex" });
	const claude = cfg.profiles["claude-code"];
	claude.systemPrompt = { mode: "file" };
	const path = fileURLToPath(new URL("./prompts/claude-code.md", import.meta.url));
	assert.equal(effectiveSpec(cfg, claude).file, path);
	assert.equal(effectiveSpec(cfg, { ...claude }).file, undefined);
	assert.equal(effectiveSpec(cfg, { ...claude }, "claude-code").file, path);
	assert.deepEqual(claude.systemPrompt, { mode: "file" });
});

test("Antigravity profile resolves a CLI-shaped User-Agent without protocol body patches", () => {
	const profile = normalizeConfig(undefined).profiles.antigravity;
	assert.equal(profile.version, "1.5.23");
	assert.equal(profile.npmPackage, "");
	assert.equal(profile.ensureCodexIdentity, false);
	assert.equal(profile.ensureMetadataUserId, false);
	assert.equal(profile.prependBillingSystem, false);
	assert.deepEqual(profile.bodyPatch, {});

	const headers: Record<string, string | null> = { "User-Agent": "pi/1.0", "X-Extra": "keep" };
	rewriteHeaders(headers, profile, {
		version: profile.version,
		sessionId: "session",
		uuid: () => "uuid",
		vars: { ...profile.templateVars, antigravity_os_type: "linux", antigravity_arch: "amd64" },
	});
	assert.equal(
		headers["User-Agent"],
		"antigravity/cli/1.5.23 (aidev_client; os_type=linux; arch=amd64; cl=1035033525; auth_method=consumer)",
	);
	assert.equal(headers["X-Extra"], "keep");
});

test("older configs backfill Antigravity while preserving custom profiles", () => {
	const config = normalizeConfig({
		active: "antigravity",
		profiles: { custom: { label: "Custom", version: "7.0", headers: { "X-Test": "yes" } } as any },
	});
	assert.equal(config.active, "antigravity");
	assert.equal(config.profiles.antigravity.version, DEFAULT_PROFILES.antigravity.version);
	assert.equal(config.profiles.custom.headers["X-Test"], "yes");
});

test("Antigravity OS and architecture placeholders cover supported platform tokens", () => {
	const config = normalizeConfig(undefined);
	const p = config.profiles.antigravity;
	const tctx = { version: p.version, sessionId: "session", uuid: () => "uuid", vars: p.templateVars };
	const ua = resolveTemplate(p.headers["User-Agent"]!, tctx);
	assert.match(ua, /os_type=(linux|macos|windows|unknown)/);
	assert.match(ua, /arch=(amd64|arm64|386|[a-z0-9]+)/);
});
