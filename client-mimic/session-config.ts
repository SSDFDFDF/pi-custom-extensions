/**
 * Durable, full config snapshots keyed by Pi session ID, independent of the
 * bounded identity store. Global config is only a seed for missing sessions.
 * All mutations hold a strict per-session lock through read/modify/atomic write.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, loadConfig, normalizeConfig, type MimicConfig } from "./config.ts";
import { atomicWriteFile, withFileLock } from "./fs-util.ts";

export interface SessionConfigSnapshot {
	schemaVersion: 1;
	piSessionId: string;
	config: MimicConfig;
	/** Records without a revision are read as revision 0. New writes increment it. */
	revision: number;
}

export interface SessionConfigWriteOptions {
	/** Compare under the lock; revision 0 also matches a missing record. */
	expectedRevision?: number;
}

/** No raw ID is used as a path component, even for empty or non-UUID IDs. */
export function sessionConfigPath(piSessionId: string): string {
	if (typeof piSessionId !== "string") throw new TypeError("client-mimic: Pi session ID must be a string");
	const key = createHash("sha256").update(piSessionId).digest("hex");
	return join(agentDir(), "client-mimic", "session-configs", `${key}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isSystemPrompt(value: unknown, allowInherit: boolean): boolean {
	if (!isRecord(value)) return false;
	const modes = allowInherit ? ["inherit", "off", "neutral", "file"] : ["off", "neutral", "file"];
	return typeof value.mode === "string" && modes.includes(value.mode)
		&& (value.file === undefined || typeof value.file === "string")
		&& (value.apply === undefined || (typeof value.apply === "string" && ["replace", "prepend", "append"].includes(value.apply)));
}

/** Validate full stored snapshots before normalization can supply defaults. */
function isConfig(value: unknown): value is MimicConfig {
	if (!isRecord(value) || typeof value.enabled !== "boolean"
		|| typeof value.active !== "string" || !value.active
		|| !isSystemPrompt(value.systemPrompt, false) || !isRecord(value.profiles)
		|| !isStringList(value.wrapProviders)) return false;
	if (value.active !== "off" && !Object.hasOwn(value.profiles, value.active)) return false;
	return Object.values(value.profiles).every((profile) => {
		if (!isRecord(profile)) return false;
		return typeof profile.label === "string" && !!profile.label
			&& typeof profile.version === "string" && !!profile.version
			&& typeof profile.npmPackage === "string"
			&& isRecord(profile.headers)
			&& Object.values(profile.headers).every((header) => header === null || typeof header === "string")
			&& isStringList(profile.stripHeaders) && isRecord(profile.bodyPatch)
			&& typeof profile.ensureMetadataUserId === "boolean"
			&& typeof profile.prependBillingSystem === "boolean"
			&& typeof profile.ensureCodexIdentity === "boolean"
			&& typeof profile.codexResponsesLite === "boolean"
			&& isRecord(profile.templateVars)
			&& Object.values(profile.templateVars).every((entry) => typeof entry === "string")
			&& isSystemPrompt(profile.systemPrompt, true);
	});
}

function isRevision(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readSnapshot(piSessionId: string, path: string): SessionConfigSnapshot | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error(`Invalid client-mimic session config JSON: ${path}`);
	}
	if (!isRecord(raw) || raw.schemaVersion !== 1 || raw.piSessionId !== piSessionId
		|| (raw.revision !== undefined && !isRevision(raw.revision)) || !isConfig(raw.config)) {
		throw new Error(`Invalid client-mimic session config snapshot: ${path}`);
	}
	return { schemaVersion: 1, piSessionId, config: normalizeConfig(raw.config), revision: raw.revision ?? 0 };
}

/** Read config and revision together for optional optimistic concurrency checks. */
export function loadSessionConfigSnapshot(piSessionId: string): SessionConfigSnapshot | undefined {
	return readSnapshot(piSessionId, sessionConfigPath(piSessionId));
}

/** Missing is undefined; corrupt, mismatched, unsupported or unreadable files throw. */
export function loadSessionConfig(piSessionId: string): MimicConfig | undefined {
	return loadSessionConfigSnapshot(piSessionId)?.config;
}

function writeSnapshot(piSessionId: string, path: string, config: MimicConfig, revision: number): MimicConfig {
	if (!isRevision(revision)) throw new Error(`client-mimic session config revision exhausted: ${path}`);
	// normalizeConfig is shallow in bodyPatch; round-trip to detach nested caller
	// data and validate what will actually be persisted, without resolving templates.
	const snapshotConfig: unknown = JSON.parse(JSON.stringify(normalizeConfig(config)));
	if (!isConfig(snapshotConfig)) throw new Error(`Invalid client-mimic session config: ${path}`);
	const record: SessionConfigSnapshot = { schemaVersion: 1, piSessionId, config: snapshotConfig, revision };
	atomicWriteFile(path, `${JSON.stringify(record, null, 2)}\n`);
	return snapshotConfig;
}

/**
 * Restore an existing session unchanged. Create once from the parent's current
 * snapshot when available, otherwise loadConfig(). No parent is created, and
 * later parent/global changes never reseed an existing child. The optional seed
 * patch (e.g. a launch flag) applies only when creating the snapshot.
 */
export function initializeSessionConfig(
	piSessionId: string,
	parentId?: string,
	seedPatch: Partial<MimicConfig> = {},
): MimicConfig {
	const path = sessionConfigPath(piSessionId);
	const existing = readSnapshot(piSessionId, path);
	if (existing) return existing.config;
	return withFileLock(path, () => {
		const latest = readSnapshot(piSessionId, path);
		if (latest) return latest.config;
		const parent = parentId !== undefined && parentId !== piSessionId ? loadSessionConfig(parentId) : undefined;
		return writeSnapshot(piSessionId, path, normalizeConfig({ ...(parent ?? loadConfig()), ...seedPatch }), 1);
	}, { strict: true, timeoutMs: 200 });
}

function mutateSessionConfig(
	piSessionId: string,
	update: (latest: MimicConfig | undefined) => MimicConfig,
	options: SessionConfigWriteOptions,
): MimicConfig {
	const path = sessionConfigPath(piSessionId);
	if (options.expectedRevision !== undefined && !isRevision(options.expectedRevision)) {
		throw new TypeError("client-mimic: expectedRevision must be a non-negative safe integer");
	}
	return withFileLock(path, () => {
		const latest = readSnapshot(piSessionId, path);
		const revision = latest?.revision ?? 0;
		if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
			throw new Error(`client-mimic session config revision conflict: ${path} (expected ${options.expectedRevision}, found ${revision})`);
		}
		return writeSnapshot(piSessionId, path, update(latest?.config), revision + 1);
	}, { strict: true, timeoutMs: 200 });
}

export type SessionConfigPatch = Partial<MimicConfig> | ((latest: MimicConfig) => Partial<MimicConfig>);

/**
 * Merge a top-level patch into the latest locked snapshot, seeding a missing
 * session from loadConfig(). A callback runs under that same lock; use it to
 * merge nested profiles without overwriting concurrent edits. Object patches
 * replace nested fields, not deep-merge them; use expectedRevision if stale.
 */
export function saveSessionConfig(
	piSessionId: string,
	patch: SessionConfigPatch,
	options: SessionConfigWriteOptions = {},
): MimicConfig {
	return mutateSessionConfig(piSessionId, (stored) => {
		const latest = stored ?? loadConfig();
		const changes = typeof patch === "function" ? patch(latest) : patch;
		return normalizeConfig({ ...latest, ...changes });
	}, options);
}

/** Explicit whole-snapshot replacement; unlike patch creation it needs no global seed. */
export function replaceSessionConfig(
	piSessionId: string,
	config: MimicConfig,
	options: SessionConfigWriteOptions = {},
): MimicConfig {
	return mutateSessionConfig(piSessionId, () => config, options);
}
