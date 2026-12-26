/**
 * Cross-extension outbound-rewrite service.
 *
 * `client-mimic` normally applies its client identity through pi's
 * `before_provider_headers` / `before_provider_request` hooks. Those hooks only
 * run on the agent's own request path. Out-of-band provider calls — most
 * importantly context compaction (`completeSummarization` -> provider
 * `streamSimple`) and extension-issued probe requests — bypass them, so a
 * gateway that gates on the client fingerprint rejects those requests while
 * normal turns succeed.
 *
 * This module publishes the same rewrite logic on a process-global symbol so
 * other extensions can apply it to their own outbound requests. The contract is
 * intentionally tiny and versioned; consumers resolve it defensively and keep
 * working when client-mimic is absent, disabled, or reloaded.
 *
 * Session-aware consumers use the optional registry to avoid borrowing another
 * session's identity in same-process SDK hosts. The original singleton remains
 * available for v1 consumers; reloads replace rather than stack for each key.
 */

/** Legacy v1 singleton key. Consumers must use the same string via `Symbol.for`. */
export const REWRITE_SERVICE_KEY = Symbol.for("pi.client-mimic.rewrite-service");

/** Optional `Map<Pi session id, service>`; an empty map still forbids fallback. */
export const REWRITE_SERVICE_REGISTRY_KEY = Symbol.for("pi.client-mimic.rewrite-service-registry");

/** Contract version; optional additions do not require a bump. */
export const REWRITE_SERVICE_VERSION = 1;

export type RewritePhase = "turn" | "compaction" | "test";

/** Model coordinates; all fields may be empty strings when unknown. */
export interface RewriteModelInfo {
	provider: string;
	api: string;
	id: string;
}

export interface RewriteOutcome {
	/** Active profile key that applied, or null when nothing was applied. */
	profile: string | null;
	/** Reason nothing applied, for diagnostics. */
	skipped?: string;
}

export interface PatchOutcome extends RewriteOutcome {
	/** Payload after body patches (the original object when unchanged). */
	payload: unknown;
}

/**
 * Service surface exposed to other extensions.
 *
 * Ordering contract: `rewriteHeaders` mints the per-request identity (Codex
 * turn id), so callers that send a payload must call it *before*
 * `patchPayload` — exactly like pi's two hooks run for a normal turn.
 */
export interface ClientMimicRewriteService {
	version: typeof REWRITE_SERVICE_VERSION;
	/** Active profile key, or null when mimic is disabled or set to "off". */
	activeProfile(): string | null;
	/** Rewrite headers in place. Mints one per-request identity. */
	rewriteHeaders(headers: Record<string, string | null>, model: RewriteModelInfo): RewriteOutcome;
	/** Patch a provider payload using the identity minted by `rewriteHeaders`. */
	patchPayload(payload: unknown, model: RewriteModelInfo): PatchOutcome;
	/** Capture request-local hooks/state; consumers call once before rewriting. */
	snapshot?(): ClientMimicRewriteService;
	/**
	 * Replace this conversation's outbound identity with a fresh, independent root
	 * (new session/thread/window ids, no parent thread) and persist it. The active
	 * profile and session configuration stay untouched. Optional: consumers must
	 * treat its absence as "this client-mimic cannot rotate".
	 */
	rotateSessionIdentity?(manager: object): RotateOutcome;
	/** Exact live owner; a session id may be open in more than one SDK instance. */
	ownsSession?(manager: object): boolean;
}

export interface RotateOutcome {
	/** True only when a new identity was persisted and is used by later requests. */
	rotated: boolean;
	/** Why nothing was rotated, for diagnostics. */
	reason?: string;
}

type GlobalWithService = typeof globalThis & {
	[key: symbol]: unknown;
};

/**
 * What the extension supplies; the factory contains rewrite failures and adds
 * diagnostics. Optional snapshot acquisition can throw; consumers fail open.
 */
export interface RewriteHooks {
	/** Active profile key, or null when disabled / "off". */
	activeProfile(): string | null;
	/** Why no profile is active (diagnostics). */
	inactiveReason(): string;
	/** Apply header rewrites in place. May mint the per-request identity. */
	applyHeaders(headers: Record<string, string | null>): void;
	/** Apply payload patches; return the payload (the same object when unchanged). */
	applyPayload(payload: unknown): unknown;
	/** Capture profile/identity state for one request, with its own turn identity. */
	snapshot?(): RewriteHooks;
	ownsSession?(manager: object): boolean;
	/** Persist and switch to a fresh independent identity; keeps profile/config. */
	rotateIdentity?(): RotateOutcome;
}

/**
 * Build the published service from the extension's hooks. Header/payload
 * failures are contained: the request still goes out, unrewritten.
 */
export function createRewriteService(hooks: RewriteHooks): ClientMimicRewriteService {
	const profileOf = (): string | null => {
		try {
			return hooks.activeProfile();
		} catch {
			return null;
		}
	};
	const skipped = (): string => {
		try {
			return hooks.inactiveReason();
		} catch {
			return "inactive";
		}
	};
	const failure = (step: string, err: unknown): string =>
		`${step} failed: ${err instanceof Error ? err.message : String(err)}`;

	const { ownsSession, rotateIdentity } = hooks;
	return {
		version: REWRITE_SERVICE_VERSION,
		activeProfile: profileOf,
		rewriteHeaders(headers) {
			const profile = profileOf();
			if (!profile) return { profile: null, skipped: skipped() };
			try {
				hooks.applyHeaders(headers);
				return { profile };
			} catch (err) {
				return { profile: null, skipped: failure("header rewrite", err) };
			}
		},
		patchPayload(payload) {
			const profile = profileOf();
			if (!profile) return { profile: null, payload, skipped: skipped() };
			if (payload === null || typeof payload !== "object") return { profile, payload };
			try {
				return { profile, payload: hooks.applyPayload(payload) };
			} catch (err) {
				return { profile: null, payload, skipped: failure("body rewrite", err) };
			}
		},
		// Lazy and recursive: a captured hook set may itself support snapshots.
		// Snapshot failures propagate so consumers can send an unrewritten request.
		...(typeof hooks.snapshot === "function"
			? { snapshot: () => createRewriteService(hooks.snapshot!()) }
			: {}),
		// Never exposed through a captured snapshot: rotation must change the live session.
		...(typeof rotateIdentity === "function" && typeof ownsSession === "function"
			? {
				ownsSession,
				rotateSessionIdentity(manager: object) {
					try {
						if (!manager || !ownsSession(manager)) return { rotated: false, reason: "session owner mismatch" };
						if (!profileOf()) return { rotated: false, reason: skipped() };
						return rotateIdentity();
					} catch (err) {
						return { rotated: false, reason: failure("identity rotation", err) };
					}
				},
			}
			: {}),
	};
}

/** Validate the required v1 surface; optional methods do not affect compatibility. */
function serviceOf(candidate: unknown): ClientMimicRewriteService | undefined {
	if (!candidate || typeof candidate !== "object") return undefined;
	const service = candidate as Partial<ClientMimicRewriteService>;
	if (service.version !== REWRITE_SERVICE_VERSION) return undefined;
	if (typeof service.activeProfile !== "function") return undefined;
	if (typeof service.rewriteHeaders !== "function") return undefined;
	if (typeof service.patchPayload !== "function") return undefined;
	return service as ClientMimicRewriteService;
}

/**
 * Resolve by Pi session id when supplied. Once a registry exists, a missing or
 * invalid entry never falls back to the singleton (even when the map is empty).
 * Without a registry, old unkeyed publishers remain compatible.
 */
export function resolveRewriteService(piSessionId?: string): ClientMimicRewriteService | undefined {
	try {
		const holder = globalThis as GlobalWithService;
		if (piSessionId !== undefined && REWRITE_SERVICE_REGISTRY_KEY in holder) {
			const registry = holder[REWRITE_SERVICE_REGISTRY_KEY];
			return serviceOf(registry instanceof Map ? registry.get(piSessionId) : undefined);
		}
		return serviceOf(holder[REWRITE_SERVICE_KEY]);
	} catch {
		return undefined;
	}
}

/**
 * Publish (or replace) one session's service and mirror it to the v1 singleton.
 * Unkeyed legacy publishers retain last-publisher-wins behavior only while no
 * session owns a registry entry: factories running before session_start cannot
 * replace a started session's service.
 */
export function publishRewriteService(service: ClientMimicRewriteService, piSessionId?: string): void {
	const holder = globalThis as GlobalWithService;
	const existing = holder[REWRITE_SERVICE_REGISTRY_KEY];
	if (piSessionId !== undefined) {
		const registry = existing instanceof Map ? existing : new Map<string, ClientMimicRewriteService>();
		holder[REWRITE_SERVICE_REGISTRY_KEY] = registry;
		registry.set(piSessionId, service);
	} else if (existing instanceof Map && existing.size > 0) {
		return;
	}
	holder[REWRITE_SERVICE_KEY] = service;
}

/**
 * Remove only the matching owner at the supplied key. Clearing an old instance,
 * a different session, or an unkeyed factory cannot remove a session's entry.
 * Keep the empty registry as an isolation marker; legacy consumers see another
 * remaining session's service when the current singleton owner shuts down.
 */
export function clearRewriteService(service: ClientMimicRewriteService, piSessionId?: string): void {
	const holder = globalThis as GlobalWithService;
	const registry = holder[REWRITE_SERVICE_REGISTRY_KEY];
	if (piSessionId !== undefined) {
		if (!(registry instanceof Map) || registry.get(piSessionId) !== service) return;
		registry.delete(piSessionId);
		if (holder[REWRITE_SERVICE_KEY] !== service) return;
		const remaining = [...registry.values()].at(-1);
		if (remaining !== undefined) holder[REWRITE_SERVICE_KEY] = remaining;
		else delete holder[REWRITE_SERVICE_KEY];
	} else {
		if (registry instanceof Map && [...registry.values()].includes(service)) return;
		if (holder[REWRITE_SERVICE_KEY] === service) delete holder[REWRITE_SERVICE_KEY];
	}
}
