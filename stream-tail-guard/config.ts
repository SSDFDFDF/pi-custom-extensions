/** Configuration for request-scoped SSE protection. */
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export const SUPPORTED_APIS = [
	"openai-responses", "openai-completions", "anthropic-messages", "google-generative-ai",
] as const;
export type GuardApi = typeof SUPPORTED_APIS[number];
export interface TailPolicy { idleMs: number; maxMs: number }
export interface GuardConfig {
	enabled: boolean;
	apis: GuardApi[];
	/** Empty allows every provider reaching the session request middleware. */
	providers: string[];
	skipProviders: string[];
	/** Explicit per-provider soft-tail policies. No time-based closure by default. */
	tailProviders: Record<string, TailPolicy>;
	maxEventBytes: number;
	notify: boolean;
}
export const DEFAULT_CONFIG: GuardConfig = {
	enabled: true, apis: [...SUPPORTED_APIS], providers: [], skipProviders: [],
	tailProviders: {}, maxEventBytes: 8 * 1024 * 1024, notify: false,
};
export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? ".", ".pi", "agent");
}
export function configPath(): string { return join(agentDir(), "stream-tail-guard.config.json"); }
export const isGuardApi = (value: string): value is GuardApi => (SUPPORTED_APIS as readonly string[]).includes(value);

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}
function list(value: unknown, fallback: readonly string[], label: string): string[] {
	if (value === undefined) return [...fallback];
	if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) {
		throw new Error(`${label} must be an array of nonempty strings`);
	}
	return [...new Set((value as string[]).map(item => item.trim()))];
}
function boolean(value: unknown, fallback: boolean, label: string): boolean {
	if (value === undefined) return fallback;
	if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
	return value;
}
function integer(value: unknown, fallback: number, min: number, max: number, label: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${label} must be an integer between ${min} and ${max}`);
	}
	return value;
}
export function normalizeConfig(value: unknown): GuardConfig {
	const raw = record(value, "stream-tail-guard config");
	const keys = new Set(["enabled", "apis", "providers", "skipProviders", "tailProviders", "maxEventBytes", "notify"]);
	if (Object.keys(raw).some(key => !keys.has(key))) throw new Error("stream-tail-guard config contains unsupported fields");
	const apis = list(raw.apis, SUPPORTED_APIS, "apis");
	if (!apis.every(isGuardApi)) throw new Error("apis contains an unsupported API");
	const tailProviders: Record<string, TailPolicy> = Object.create(null);
	if (raw.tailProviders !== undefined) {
		for (const [provider, entry] of Object.entries(record(raw.tailProviders, "tailProviders"))) {
			if (!provider.trim() || provider.trim() !== provider) throw new Error("tailProviders keys must be provider IDs");
			const policy = record(entry, `tailProviders.${provider}`);
			if (Object.keys(policy).some(key => key !== "idleMs" && key !== "maxMs")) throw new Error("tail policy contains unsupported fields");
			const idleMs = integer(policy.idleMs, 1500, 1, 60_000, "idleMs");
			const maxMs = integer(policy.maxMs, Math.max(10_000, idleMs), idleMs, 300_000, "maxMs");
			tailProviders[provider] = { idleMs, maxMs };
		}
	}
	return {
		enabled: boolean(raw.enabled, true, "enabled"), apis,
		providers: list(raw.providers, [], "providers"), skipProviders: list(raw.skipProviders, [], "skipProviders"),
		tailProviders, maxEventBytes: integer(raw.maxEventBytes, DEFAULT_CONFIG.maxEventBytes, 1024, 64 * 1024 * 1024, "maxEventBytes"),
		notify: boolean(raw.notify, false, "notify"),
	};
}
export function loadConfig(): GuardConfig {
	let text: string;
	try { text = readFileSync(configPath(), "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return normalizeConfig({});
		throw error;
	}
	return normalizeConfig(JSON.parse(text));
}
export function saveConfig(patch: Partial<GuardConfig>): GuardConfig {
	const next = normalizeConfig({ ...loadConfig(), ...patch });
	const path = configPath();
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		try { unlinkSync(temporary); } catch { /* Already renamed, or write failed. */ }
	}
	return next;
}

/** Resolve against the actual request model, including model-level API overrides. */
export function requestPolicy(config: GuardConfig, model: { provider: string; api: string }):
	{ api: GuardApi; tailIdleMs: number; tailMaxMs: number; maxEventBytes: number } | undefined {
	if (!config.enabled || !isGuardApi(model.api) || !config.apis.includes(model.api) ||
		config.skipProviders.includes(model.provider) ||
		(config.providers.length > 0 && !config.providers.includes(model.provider))) return undefined;
	const tail = config.tailProviders[model.provider];
	return { api: model.api, tailIdleMs: tail?.idleMs ?? 0, tailMaxMs: tail?.maxMs ?? 10_000, maxEventBytes: config.maxEventBytes };
}
