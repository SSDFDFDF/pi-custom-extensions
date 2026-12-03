/**
 * Provider-level `streamSimple` wrapper that makes Claude-Code-style body
 * and header patching take effect even during pi paths that bypass extension
 * hooks — most importantly context compaction (`completeSummarization`),
 * which calls the provider's `streamSimple` directly.
 *
 * The fix: wrap the registered provider's `streamSimple` so that every call:
 *   1. Applies header rewrites (User-Agent, X-Stainless-*, anthropic-beta, etc.)
 *      by merging them into options.headers before the delegate call
 *   2. Chains an `onPayload` callback which:
 *      a. runs any pre-existing `options.onPayload` (normal-turn patches)
 *      b. applies Claude Code body helpers (metadata.user_id, billing/identity)
 *      c. ensures the `thinking` + `output_config` pair is present
 *
 * The wrapper delegates the actual HTTP call to the built-in anthropic
 * `streamSimple` from `anthropicMessagesApi()` (the explicit Pi AI compat entrypoint),
 * which reads `model.baseUrl`, `options.apiKey`, and `options.headers`.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/compat";
import {
	applyClaudeCodeBodyPatch,
	type ClaudeCodeWrapOptions,
} from "./claude-cc-body-fix.ts";
import type { TemplateContext, MimicProfile } from "./config.ts";
import { rewriteHeaders } from "./headers.ts";

export { applyClaudeCodeBodyPatch, type ClaudeCodeWrapOptions } from "./claude-cc-body-fix.ts";

/** Extended options including profile headers and template context. */
export interface WrapperOptions extends ClaudeCodeWrapOptions {
	/** The active mimic profile with headers to apply. */
	profile: MimicProfile;
	/** Template context for resolving header placeholders. */
	templateContext: TemplateContext;
}

/**
 * Build a `streamSimple` function that wraps the built-in anthropic
 * streamSimple, injecting both header rewrites and body patches.
 */
export type WrapperOptionsSource = WrapperOptions | null | (() => WrapperOptions | null);

export function createClaudeCodeStreamSimpleWrapper(
	source: WrapperOptionsSource,
	delegate = anthropicMessagesApi().streamSimple,
) {
	return function wrappedStreamSimple(model: any, context: any, options: any) {
		// Snapshot once per call: future calls see resets/profile switches, while
		// an in-flight request keeps matching headers and body.
		const opts = typeof source === "function" ? source() : source;
		if (!opts) return delegate(model, context, options);
		const prevOnPayload = options?.onPayload;

		const chainedOnPayload = async (payload: any, m: any) => {
			// 1. Run any pre-existing onPayload first (normal-turn before_provider_request).
			let current: any = payload;
			if (typeof prevOnPayload === "function") {
				const next = await prevOnPayload(current, m);
				if (next !== undefined) current = next;
			}
			// 2. Apply our Claude Code body patch.
			if (current && typeof current === "object") {
				const patched = applyClaudeCodeBodyPatch(
					current as Record<string, unknown>,
					opts,
				);
				if (patched !== undefined) return patched;
			}
			return current;
		};

		const wrappedOptions = { ...(options ?? {}) };
		// Always set onPayload so our patch runs even on compaction paths that
		// never set one. If prevOnPayload existed, it is chained inside.
		wrappedOptions.onPayload = chainedOnPayload;

		// Apply header rewrites: this fixes the core issue where compaction
		// bypasses before_provider_headers and sends pi's default headers.
		const existingHeaders = (options?.headers ?? {}) as Record<string, string | null | undefined>;
		const rewrittenHeaders = { ...existingHeaders };
		rewriteHeaders(rewrittenHeaders, opts.profile, opts.templateContext, opts.forceIdentity);
		wrappedOptions.headers = rewrittenHeaders;

		return delegate(model, context, wrappedOptions);
	};
}

/** Only public registry methods; also usable with a small test fake. */
export type WrapperModelRegistry = Pick<ExtensionContext["modelRegistry"],
	"getRegisteredProviderConfig" | "getRegisteredNativeProvider" | "getProvider">;

type ProviderRegistration = NonNullable<ReturnType<WrapperModelRegistry["getRegisteredProviderConfig"]>>;
interface Registration {
	original: ProviderRegistration | undefined;
	streamSimple: ReturnType<typeof createClaudeCodeStreamSimpleWrapper>;
	source: WrapperOptionsSource;
	/** Retained for retry if registration fails after unregister succeeded. */
	pendingRestore?: ProviderRegistration;
}

export interface WrapperRestoreResult {
	restored: string[];
	skipped: string[];
}
export interface WrapperSyncResult extends WrapperRestoreResult {
	/** Newly installed wrappers only (unchanged wrappers are not re-registered). */
	wrapped: string[];
}

const providerNames = (ids: readonly string[]): string[] =>
	[...new Set(ids.map((id) => id.trim()).filter(Boolean))];
const activeOptions = (source: WrapperOptionsSource): WrapperOptions | null =>
	typeof source === "function" ? source() : source;

function captureAndRegister(
	pi: ExtensionAPI, registry: WrapperModelRegistry, id: string, source: WrapperOptionsSource,
): Registration | undefined {
	// Legacy registration deletes a registered native provider. Do not displace
	// one: its auth, filtering and streaming cannot be preserved by this overlay.
	if (registry.getRegisteredNativeProvider(id) || !registry.getProvider(id)) return undefined;
	const original = registry.getRegisteredProviderConfig(id);
	const entry: Registration = {
		original: original === undefined ? undefined : { ...original },
		streamSimple: createClaudeCodeStreamSimpleWrapper(() => activeOptions(entry.source)),
		source,
	};
	pi.registerProvider(id, { api: "anthropic-messages", streamSimple: entry.streamSimple });
	return entry;
}

function ownsRegistration(registry: WrapperModelRegistry, id: string, entry: Registration): boolean {
	const current = registry.getRegisteredProviderConfig(id);
	return !registry.getRegisteredNativeProvider(id)
		&& current?.streamSimple === entry.streamSimple && current.api === "anthropic-messages";
}

function restoreRegistration(
	pi: ExtensionAPI, registry: WrapperModelRegistry, id: string, entry: Registration,
): "restored" | "lost" | "failed" {
	try {
		if (entry.pendingRestore) {
			// Retry only while the slot is still empty, never over a newer owner.
			if (registry.getRegisteredProviderConfig(id) || registry.getRegisteredNativeProvider(id)) return "lost";
			pi.registerProvider(id, entry.pendingRestore);
			return "restored";
		}
		if (!ownsRegistration(registry, id, entry)) return "lost";
		const restored = { ...registry.getRegisteredProviderConfig(id)! };
		// Restore only our two fields. Preserve unrelated overrides merged by
		// another extension after installation (headers, models, auth, etc.).
		for (const key of ["api", "streamSimple"] as const) {
			delete restored[key];
			if (entry.original?.[key] !== undefined) Object.assign(restored, { [key]: entry.original[key] });
		}
		// Re-registering undefined fields would leave the wrapper/api behind,
		// because registerProvider merges defined fields. Clear the slot first.
		pi.unregisterProvider(id);
		if (entry.original !== undefined || Object.keys(restored).length) {
			entry.pendingRestore = restored;
			pi.registerProvider(id, restored);
		}
		return "restored";
	} catch (err) {
		console.error(`[client-mimic] failed to restore provider "${id}":`, err);
		return "failed";
	}
}

/**
 * Install a reversible legacy overlay after startup, using ctx.modelRegistry.
 * Native/unknown providers are skipped. Without a registry we fail closed:
 * overwriting a config without first capturing it cannot be safely undone.
 * Call restore() when disabling the profile or during session_shutdown.
 * A null source alone does NOT restore provider dispatch; it only stops patches.
 */
export function registerClaudeCodeWrappers(
	pi: ExtensionAPI,
	providerIds: readonly string[],
	opts: WrapperOptionsSource,
	registry?: WrapperModelRegistry,
): { wrapped: string[]; skipped: string[]; restore: () => WrapperRestoreResult } {
	const wrapped: string[] = [];
	const skipped: string[] = [];
	const entries = new Map<string, Registration>();
	for (const id of providerNames(providerIds)) {
		try {
			const entry = registry && activeOptions(opts) ? captureAndRegister(pi, registry, id, opts) : undefined;
			if (entry) { entries.set(id, entry); wrapped.push(id); }
			else skipped.push(id);
		} catch (err) {
			console.error(`[client-mimic] failed to wrap provider "${id}":`, err);
			skipped.push(id);
		}
	}
	return {
		wrapped, skipped,
		restore: () => {
			const result: WrapperRestoreResult = { restored: [], skipped: [] };
			for (const [id, entry] of entries) {
				entry.source = null;
				const outcome = restoreRegistration(pi, registry!, id, entry);
				if (outcome !== "failed") entries.delete(id);
				result[outcome === "restored" ? "restored" : "skipped"].push(id);
			}
			return result;
		},
	};
}

/**
 * Create once per extension instance; call on session_start and immediately
 * after every session-local profile/enabled/wrapProviders change:
 *   sync(ctx.modelRegistry, cfg.wrapProviders, currentWrapOptions)
 * Use sync(ctx.modelRegistry, [], null) during session_shutdown.
 * The source is still resolved per request, keeping in-flight identity snapshots.
 * Registry-local bookkeeping prevents one registry's cleanup touching another.
 */
export function createClaudeCodeWrapperSync(pi: ExtensionAPI) {
	const registrations = new WeakMap<WrapperModelRegistry, Map<string, Registration>>();
	return function sync(
		registry: WrapperModelRegistry, providerIds: readonly string[], source: WrapperOptionsSource,
	): WrapperSyncResult {
		const desired = new Set(activeOptions(source) ? providerNames(providerIds) : []);
		let entries = registrations.get(registry);
		if (!entries) { entries = new Map(); registrations.set(registry, entries); }
		const result: WrapperSyncResult = { wrapped: [], restored: [], skipped: [] };
		for (const [id, entry] of entries) {
			entry.source = desired.has(id) ? source : null;
			if (desired.has(id)) {
				// A newer owner wins. Keep the record until deactivation so repeated
				// syncs cannot silently recapture and overwrite somebody else's stream.
				if (!ownsRegistration(registry, id, entry)) result.skipped.push(id);
				continue;
			}
			const outcome = restoreRegistration(pi, registry, id, entry);
			if (outcome !== "failed") entries.delete(id);
			result[outcome === "restored" ? "restored" : "skipped"].push(id);
		}
		for (const id of desired) {
			if (entries.has(id)) continue;
			try {
				const entry = captureAndRegister(pi, registry, id, source);
				if (entry) { entries.set(id, entry); result.wrapped.push(id); }
				else result.skipped.push(id);
			} catch (err) {
				console.error(`[client-mimic] failed to wrap provider "${id}":`, err);
				result.skipped.push(id);
			}
		}
		return result;
	};
}
