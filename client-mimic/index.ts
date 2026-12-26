/**
 * client-mimic — Pi extension
 *
 * Rewrites outgoing provider HTTP headers (and optionally top-level request-body
 * fields) so pi presents itself as another client — e.g. OpenAI Codex CLI
 * (codex_cli_rs), Anthropic Claude Code (claude-cli / tengu), or the
 * Antigravity CLI-shaped User-Agent used by gateway compatibility tests.
 *
 * Purpose: interop with a self-hosted gateway/relay that gates on a specific
 * client identity. This only touches HTTP headers and request-body JSON. It does
 * NOT change TLS/JA3 or HTTP2 transport fingerprints — those are out of reach for
 * an extension. If your gateway validates transport-level fingerprints, this is
 * not enough on its own.
 *
 * Commands:
 *   /mimic                 show status
 *   /mimic on|off          master switch
 *   /mimic use <profile>   activate a profile (codex | codex-lite | claude-code | antigravity | off)
 *   /mimic list            list profiles
 *   /mimic show [profile]  print a profile's resolved headers/body/prompt mode
 *   /mimic reset-config    copy the global template into the current session
 *   /mimic reset-ids       reset selected conversation identities, preserving config
 *   /mimic ids             show current identities
 *   /mimic prompt [...]    system-prompt control:
 *                            /mimic prompt                       show config (all levels)
 *                            /mimic prompt <off|neutral>         set this session's fallback
 *                            /mimic prompt <profile> <inherit|off|neutral|file> [path]
 *   /mimic update [name]   pull latest version from npm and refresh {version}
 *
 * System prompt: this extension also owns pi's system prompt via
 * before_agent_start (folding in the old standalone neutral-system-prompt.ts).
 * The active profile's systemPrompt spec wins unless it is "inherit", in which
 * case the session's MimicConfig.systemPrompt applies (default: neutral rewrite).
 * Global config is only a template; /mimic defaults explicitly edits that template.
 *
 * Flag:
 *   --mimic <profile>      temporarily select a profile in the startup conversation
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	ensureClaudeMetadata,
	prependClaudeBillingSystem,
} from "./claude-body.ts";
import {
	advanceWindowChain,
	createInitialIdentityState,
	ensureCodexIdentity,
	extractSessionIdFromPath,
	IDENTITY_RESET_FIELDS,
	inheritsParentIdentity,
	loadIdentityStore,
	persistIdentityState,
	resolveCodexIdentityOnSessionStart,
	rotateIdentityState,
	saveIdentityStore,
	uuidV7,
	type CodexIdentityState,
	type CodexIdentityStore,
	type IdentityResetField,
} from "./codex-identity.ts";
import { applyCodexResponsesLite } from "./codex-lite.ts";
import { createIsolationToggleTracker, rolloverGloballyEnabled } from "./isolation.ts";
import {
	bundledPromptPath,
	DEFAULT_CONFIG,
	describeSystemPrompt,
	formatStatus,
	loadConfig,
	saveConfig,
	type MimicConfig,
	type MimicProfile,
	type SystemPromptSpec,
	type TemplateContext,
} from "./config.ts";
import { rewriteHeaders } from "./headers.ts";
import {
	clearRewriteService,
	createRewriteService,
	publishRewriteService,
	type ClientMimicRewriteService,
	type RewriteModelInfo,
} from "./rewrite-service.ts";
import {
	initializeSessionConfig,
	loadSessionConfig,
	replaceSessionConfig,
	saveSessionConfig,
	sessionConfigPath,
} from "./session-config.ts";
import { applySystemPrompt, effectiveSpec } from "./system-prompt.ts";
import { applyVersionUpdates, formatUpdateResults, updateVersions } from "./update.ts";
import {
	createClaudeCodeWrapperSync,
	type WrapperOptions,
} from "./provider-wrap.ts";

const FLAG = "mimic";
const STATUS_KEY = "client-mimic";
const RESET_TEMPLATE_KEYS = new Set([
	"session_id", "thread_id", "parent_thread_id", "window_id", "first_window_id",
	"previous_window_id", "window_number", "turn_id", "installation_id", "uuid", "uuid_v7",
]);

const RESET_ID_ALIASES: Record<string, readonly IdentityResetField[]> = {
	all: IDENTITY_RESET_FIELDS,
	ids: IDENTITY_RESET_FIELDS,
	identity: IDENTITY_RESET_FIELDS,
	session: ["session_id"],
	session_id: ["session_id"],
	"session-id": ["session_id"],
	thread: ["thread_id"],
	thread_id: ["thread_id"],
	"thread-id": ["thread_id"],
	parent: ["parent_thread_id"],
	parent_thread_id: ["parent_thread_id"],
	"parent-thread-id": ["parent_thread_id"],
	window: ["window_id", "first_window_id", "previous_window_id", "window_number"],
	window_id: ["window_id"],
	"window-id": ["window_id"],
	first_window_id: ["first_window_id"],
	"first-window-id": ["first_window_id"],
	previous_window_id: ["previous_window_id"],
	"previous-window-id": ["previous_window_id"],
	window_number: ["window_number"],
	"window-number": ["window_number"],
	turn: ["turn_id"],
	turn_id: ["turn_id"],
	"turn-id": ["turn_id"],
	installation: ["installation_id"],
	installation_id: ["installation_id"],
	"installation-id": ["installation_id"],
	device: ["device_id"],
	device_id: ["device_id"],
	"device-id": ["device_id"],
	claude: ["claude_session_id"],
	claude_session_id: ["claude_session_id"],
	"claude-session-id": ["claude_session_id"],
};

type ResetSelection =
	| { fields: readonly IdentityResetField[]; label: string }
	| { error: string };

function parseResetSelection(parts: string[]): ResetSelection {
	if (!parts.length) return { fields: IDENTITY_RESET_FIELDS, label: "all managed IDs" };
	const tokens = parts.join(" ").toLowerCase().split(/\s*,\s*|\s+/);
	if (tokens.includes("")) return { error: "Expected an ID between separators." };
	const selected = new Set<IdentityResetField>();
	for (const token of tokens) {
		if (!Object.hasOwn(RESET_ID_ALIASES, token)) {
			return {
				error: `Unknown ID "${token}". Choose from: ${Object.keys(RESET_ID_ALIASES).join(", ")}`,
			};
		}
		for (const field of RESET_ID_ALIASES[token]) selected.add(field);
	}
	const fields = IDENTITY_RESET_FIELDS.filter((field) => selected.has(field));
	return { fields, label: fields.join(", ") };
}

export default function clientMimic(pi: ExtensionAPI) {
	pi.registerFlag(FLAG, {
		description: "Temporarily select a client-mimic profile for the startup conversation.",
		type: "string",
	});

	let cfg: MimicConfig = loadConfig();
	let sessionKey = "";
	let configReady = false;
	let launchProfile: string | undefined;
	let commandBusy = false;
	let requestRewrite: ClientMimicRewriteService | undefined;
	// Codex and Claude identities stored together per Pi conversation.
	const identityStore: CodexIdentityStore = { byPiSession: {} };
	let identity: CodexIdentityState = createInitialIdentityState("");
	/** Manager of the conversation that owns `identity`; keys the live toggle. */
	let activeManager: object | undefined;
	let notifyUser: ((text: string, level: "info" | "warning" | "error") => void) | undefined;

	/**
	 * Replace an inherited identity with an independent root, in place. Used when
	 * session-rollover turns on while this conversation is already running. Never
	 * touches the session configuration or the active profile, and never touches a
	 * conversation other than the one that owns the toggled manager.
	 */
	const detachFromParent = (manager: object): boolean => {
		if (manager !== activeManager) return false;
		if (!sessionKey || identity.piSessionKey !== sessionKey) return false;
		if (!inheritsParentIdentity(identity, sessionKey, identityStore)) return false;
		const next = rotateIdentityState(identity);
		const staged: CodexIdentityStore = { byPiSession: {} };
		persistIdentityState(staged, next);
		try {
			// Persist first: a lock timeout must leave the live identity untouched.
			saveIdentityStore(staged, undefined, { onlyKey: sessionKey, strict: true });
		} catch (err) {
			notifyUser?.(
				`client-mimic: could not detach this conversation from its parent identity: ${err instanceof Error ? err.message : String(err)}`,
				"error",
			);
			return false;
		}
		identity = next;
		persistIdentityState(identityStore, next);
		// Drop any snapshot captured before the detachment.
		requestRewrite = undefined;
		notifyUser?.("client-mimic: session-rollover is enabled; this conversation now uses an independent identity.", "info");
		return true;
	};

	/**
	 * Subscribed before any session starts, so a toggle emitted by another
	 * extension's session_start is never missed regardless of load order.
	 * `pi.events` is absent in hosts that do not provide a bus; the persisted
	 * switch still applies there.
	 */
	const isolation = createIsolationToggleTracker(
		pi.events?.on ? (channel, handler) => pi.events.on(channel, handler) : undefined,
		(manager) => { detachFromParent(manager); },
	);

	const refresh = () => {
		if (!sessionKey) return;
		const stored = loadSessionConfig(sessionKey);
		if (!stored) throw new Error("Session configuration is missing; run /reload.");
		cfg = stored;
		configReady = true;
		if (launchProfile && launchProfile !== "off" && !Object.hasOwn(cfg.profiles, launchProfile)) {
			launchProfile = undefined;
		}
	};

	const effectiveActive = (): string => launchProfile ?? cfg.active;

	/** Effective profile comes only from this conversation's snapshot. */
	const effectiveProfile = (): MimicProfile | null => {
		if (!configReady || !cfg.enabled) return null;
		const key = effectiveActive();
		if (key === "off") return null;
		return cfg.profiles[key] ?? null;
	};

	const persistCurrentIdentity = () => {
		persistIdentityState(identityStore, identity);
		saveIdentityStore(identityStore, undefined, { onlyKey: identity.piSessionKey });
	};

	/** Session id exposed in headers/body: Claude profile wants v4; Codex keeps tree ids. */
	const isClaudeProfile = (profile: MimicProfile): boolean =>
		!profile.ensureCodexIdentity && (profile.ensureMetadataUserId || profile.prependBillingSystem ||
			Object.keys(profile.headers).some((name) => name.toLowerCase() === "x-claude-code-session-id"));
	const headerSessionId = (profile: MimicProfile): string =>
		isClaudeProfile(profile) ? identity.claudeSessionId : identity.sessionId;

	const templateCtx = (profile: MimicProfile, ids = identity): TemplateContext => {
		const sessionId = isClaudeProfile(profile) ? ids.claudeSessionId : ids.sessionId;
		return {
			version: profile.version,
			sessionId,
			threadId: ids.threadId,
			parentThreadId: ids.parentThreadId,
			windowId: ids.windowId,
			firstWindowId: ids.firstWindowId,
			previousWindowId: ids.previousWindowId,
			windowNumber: ids.windowNumber,
			turnId: ids.turnId,
			installationId: ids.installationId,
			uuid: () => crypto.randomUUID(),
			uuidV7: () => uuidV7(),
			vars: Object.fromEntries(Object.entries(profile.templateVars).filter(([key]) =>
				!RESET_TEMPLATE_KEYS.has(key))),
		};
	};

	const updateFooter = (ctx: Pick<ExtensionContext, "hasUI" | "ui">) => {
		if (!ctx.hasUI) return;
		const key = effectiveActive();
		if (!configReady || !cfg.enabled || key === "off" || !cfg.profiles[key]) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		ctx.ui.setStatus(STATUS_KEY, `mimic:${key}`);
	};

	/**
	 * Register provider-level `streamSimple` wrappers (body and header patching
	 * at the lowest layer) so the patches survive code paths that bypass extension
	 * hooks — chiefly context compaction. Only Claude-shaped profiles can wrap
	 * Anthropic providers; applying this wrapper to Codex would change its API.
	 * Options are resolved afresh per request so resets and on/off apply without
	 * nested registrations or stale session snapshots.
	 */
	const syncWrappers = createClaudeCodeWrapperSync(pi);
	const currentWrapOptions = (): WrapperOptions | null => {
		const profile = effectiveProfile();
		if (!profile || (!profile.ensureMetadataUserId && !profile.prependBillingSystem)) return null;
		return {
			deviceId: identity.deviceId,
			sessionId: headerSessionId(profile),
			ensureMetadataUserId: profile.ensureMetadataUserId,
			prependBillingSystem: profile.prependBillingSystem,
			version: profile.version,
			enforceThinkingIdentity: true,
			forceIdentity: true,
			profile,
			templateContext: templateCtx(profile),
		};
	};
	const syncProviderWrappers = (ctx: Pick<ExtensionContext, "hasUI" | "ui" | "modelRegistry">) => {
		// Never install an irreversible provider overlay without registry ownership.
		if (!ctx.modelRegistry) return;
		const { wrapped, restored, skipped } = syncWrappers(ctx.modelRegistry, cfg.wrapProviders, currentWrapOptions);
		if (ctx.hasUI) {
			if (wrapped.length) {
				ctx.ui.notify(
					`client-mimic: wrapped provider streamSimple for ${wrapped.join(", ")}`,
					"info",
				);
			}
			if (restored.length) ctx.ui.notify(`client-mimic: restored provider dispatch for ${restored.join(", ")}`, "info");
			for (const id of skipped) {
				ctx.ui.notify(`client-mimic: cannot safely wrap/restore provider "${id}" (native, missing, or owned by another extension)`, "warning");
			}
		}
	};

	// ── Lifecycle ────────────────────────────────────────────────────────────

	pi.on("session_start", (event, ctx) => {
		if (sessionKey) clearRewriteService(rewriteService, sessionKey);
		sessionKey = ctx.sessionManager.getSessionId();
		activeManager = ctx.sessionManager;
		notifyUser = ctx.hasUI
			? (text, level) => ctx.ui.notify(text, level)
			: undefined;
		configReady = false;
		launchProfile = undefined;
		requestRewrite = undefined;
		try {
			identityStore.byPiSession = loadIdentityStore().byPiSession;
		} catch (err) {
			identityStore.byPiSession = {};
			if (ctx.hasUI) {
				ctx.ui.notify(`client-mimic: ${err instanceof Error ? err.message : String(err)}`, "warning");
			}
		}
		// session-rollover meters by client session id, so an enabled switch forbids
		// inheriting a parent's identity: this conversation gets its own root. The
		// persisted switch covers other processes; the live toggle covers a switch
		// flipped while this conversation was already running.
		const independent = rolloverGloballyEnabled() || isolation.isEnabled(ctx.sessionManager);
		identity = resolveCodexIdentityOnSessionStart(event, ctx.sessionManager, identityStore, { independent });
		persistCurrentIdentity();

		try {
			const parentPath = ctx.sessionManager.getHeader()?.parentSession
				?? (event.reason === "fork" ? event.previousSessionFile : undefined);
			cfg = initializeSessionConfig(sessionKey, extractSessionIdFromPath(parentPath));
			configReady = true;
			// Reload and session replacement restore the saved configuration.
			const flagValue = event.reason === "startup" ? pi.getFlag(FLAG) : undefined;
			if (typeof flagValue === "string" && flagValue.trim()) {
				const target = flagValue.trim().toLowerCase();
				if (target === "off" || Object.hasOwn(cfg.profiles, target)) {
					launchProfile = target;
				} else if (ctx.hasUI) {
					ctx.ui.notify(`client-mimic: unknown profile "${target}" from --mimic; ignoring.`, "warning");
				}
			}
		} catch (err) {
			configReady = false;
			if (ctx.hasUI) ctx.ui.notify(`client-mimic: session config unavailable; mimic disabled: ${err instanceof Error ? err.message : String(err)}`, "error");
		}
		publishRewriteService(rewriteService, sessionKey);
		updateFooter(ctx);

		// Provider-level wrapping: when a Claude-Code-shaped profile is active and
		// the user listed provider ids in `wrapProviders`, wrap their
		// `streamSimple` so the body patches (incl. the thinking+output_config
		// identity pair) also take effect during compaction, which calls the
		// provider's `streamSimple` directly and skips `before_provider_request`.
		syncProviderWrappers(ctx);

		if (ctx.hasUI) {
			const p = effectiveProfile();
			if (p) {
				const tree =
					identity.parentThreadId != null
						? ` child thread=${identity.threadId.slice(0, 8)}… session=${identity.sessionId.slice(0, 8)}…`
						: ` root=${identity.sessionId.slice(0, 8)}…`;
				ctx.ui.notify(
					`client-mimic active: ${effectiveActive()} (${p.label} v${p.version})${tree} win#${identity.windowNumber}`,
					"info",
				);
			}
		}
	});

	// Compact advances the Codex context-window chain (session/thread unchanged).
	pi.on("session_compact", (_event, ctx) => {
		const win = advanceWindowChain(identity);
		identity = { ...identity, ...win };
		persistCurrentIdentity();
		if (ctx.hasUI && effectiveProfile()?.ensureCodexIdentity) {
			ctx.ui.notify(
				`client-mimic: context window advanced → #${identity.windowNumber} ${identity.windowId.slice(0, 8)}…`,
				"info",
			);
		}
	});

	// Unpublish the shared service when this instance is torn down (quit, reload,
	// or session replacement). The identity check keeps a successor instance's
	// freshly published service intact.
	pi.on("session_shutdown", (_event, ctx) => {
		clearRewriteService(rewriteService, sessionKey);
		sessionKey = "";
		activeManager = undefined;
		notifyUser = undefined;
		configReady = false;
		launchProfile = undefined;
		requestRewrite = undefined;
		if (ctx.modelRegistry) syncWrappers(ctx.modelRegistry, [], null);
	});

	// ── Shared rewrite service (also used by other extensions) ───────────────

	const modelInfoOf = (ctx: Pick<ExtensionContext, "model">): RewriteModelInfo => ({
		provider: ctx.model?.provider ?? "",
		api: ctx.model?.api ?? "",
		id: ctx.model?.id ?? "",
	});

	/** Skip reason for diagnostics; null when a profile is active. */
	const inactiveReason = (): string =>
		!configReady ? "session config unavailable" : !cfg.enabled ? "disabled" : effectiveActive() === "off" ? "active=off" : `unknown profile "${effectiveActive()}"`;

	/**
	 * Header rewrites for one outbound request. Mints a fresh Codex turn id (one
	 * per request), matching what the `before_provider_headers` hook used to do.
	 */
	const applyHeaders = (headers: Record<string, string | null>): void => {
		const profile = effectiveProfile();
		if (!profile) return;
		if (profile.ensureCodexIdentity) {
			identity = { ...identity, turnId: uuidV7() };
		}
		rewriteHeaders(headers, profile, templateCtx(profile), true);
	};

	/** Apply the configured body patches. Returns the original object when unchanged. */
	const applyPayload = (input: unknown, profile = effectiveProfile(), ids = identity): unknown => {
		if (!profile) return input;
		if (input === null || typeof input !== "object") return input;

		const payload = { ...(input as Record<string, unknown>) };
		let changed = false;

		// 1. Shallow bodyPatch overrides (config-driven).
		const patchKeys = Object.keys(profile.bodyPatch);
		if (patchKeys.length) {
			Object.assign(payload, profile.bodyPatch);
			changed = true;
		}

		// 2. Claude Code metadata.user_id (JSON string with device/session).
		if (profile.ensureMetadataUserId) {
			if (ensureClaudeMetadata(payload, ids.deviceId, ids.claudeSessionId, true)) changed = true;
		}

		// 3. Claude Code billing/identity system preamble.
		if (profile.prependBillingSystem) {
			if (prependClaudeBillingSystem(payload, profile.version)) changed = true;
		}

		// 4. Codex Responses identity. Responses Lite uses Codex's current
		// client_metadata field; the original codex profile keeps its legacy
		// metadata shape for backwards compatibility with existing gateways.
		const isCompatibleCodexPayload = !profile.codexResponsesLite || Array.isArray(payload.input);
		if (profile.ensureCodexIdentity && isCompatibleCodexPayload) {
			if (
				ensureCodexIdentity(payload, {
					sessionId: ids.sessionId,
					threadId: ids.threadId,
					windowId: ids.windowId,
					installationId: ids.installationId,
					parentThreadId: ids.parentThreadId,
					firstWindowId: ids.firstWindowId,
					previousWindowId: ids.previousWindowId,
					windowNumber: ids.windowNumber,
					turnId: ids.turnId,
				},
				profile.codexResponsesLite ? "client_metadata" : "metadata",
				)
			) {
				changed = true;
			}
		}

		// 5. Codex Responses Lite transport contract.
		if (profile.codexResponsesLite) {
			if (applyCodexResponsesLite(payload)) changed = true;
		}

		return changed ? payload : input;
	};

	const snapshotRewrite = () => {
		const profile = effectiveProfile();
		const active = profile ? effectiveActive() : null;
		const skipped = inactiveReason();
		const previousIdentity = identity;
		const ids = profile?.ensureCodexIdentity ? { ...previousIdentity, turnId: uuidV7() } : previousIdentity;
		return {
			activeProfile: () => active,
			inactiveReason: () => skipped,
			applyHeaders(headers: Record<string, string | null>) {
				if (!profile) return;
				if (profile.ensureCodexIdentity && identity === previousIdentity) identity = ids;
				rewriteHeaders(headers, profile, templateCtx(profile, ids), true);
			},
			applyPayload: (payload: unknown) => applyPayload(payload, profile, ids),
		};
	};

	const rewriteService = createRewriteService({
		activeProfile: () => (effectiveProfile() ? effectiveActive() : null),
		inactiveReason,
		applyHeaders,
		applyPayload,
		snapshot: snapshotRewrite,
		ownsSession: (manager) => manager === activeManager && !!sessionKey && identity.piSessionKey === sessionKey,
		// Same identity set as /mimic reset-ids, without touching profile/config or
		// npm versions, and usable while the failed turn is still unwinding.
		rotateIdentity: () => {
			if (!sessionKey || identity.piSessionKey !== sessionKey) {
				return { rotated: false, reason: "session not initialized; run /reload" };
			}
			const next = rotateIdentityState(identity);
			const staged: CodexIdentityStore = { byPiSession: {} };
			persistIdentityState(staged, next);
			// Persist first: a lock timeout must leave the live identity untouched.
			saveIdentityStore(staged, undefined, { onlyKey: sessionKey, strict: true });
			identity = next;
			persistIdentityState(identityStore, next);
			// Drop any snapshot captured before the rotation.
			requestRewrite = undefined;
			return { rotated: true };
		},
	});

	// Both hooks use the same captured profile and identity. Compaction and
	// probes take their own snapshots through the service.
	pi.on("before_provider_headers", (event, ctx) => {
		requestRewrite = rewriteService.snapshot?.() ?? rewriteService;
		requestRewrite.rewriteHeaders(event.headers, modelInfoOf(ctx));
	});

	pi.on("before_provider_request", (event, ctx) => {
		const service = requestRewrite ?? rewriteService;
		requestRewrite = undefined;
		const outcome = service.patchPayload(event.payload, modelInfoOf(ctx));
		return outcome.payload !== event.payload ? outcome.payload : undefined;
	});

	// ── System prompt ──────────────────────────────────────────────────────────

	pi.on("before_agent_start", (event, ctx) => {
		// Refresh only this conversation, once at the safe turn boundary. Changes
		// made by another owner of the same conversation become visible next turn.
		requestRewrite = undefined;
		try {
			refresh();
		} catch (err) {
			configReady = false;
			if (ctx.hasUI) ctx.ui.notify(`client-mimic: cannot load session config; mimic disabled: ${err instanceof Error ? err.message : String(err)}`, "error");
		}
		syncProviderWrappers(ctx);
		updateFooter(ctx);
		// The session's fallback prompt is independent of its header switch.
		const profile = effectiveProfile();
		const spec = configReady ? effectiveSpec(cfg, profile, effectiveActive()) : { mode: "off" as const };
		const result = applySystemPrompt(event.systemPrompt, spec);
		if (result.warning && ctx.hasUI) {
			ctx.ui.notify(`client-mimic: ${result.warning}`, "warning");
		}
		return result.prompt === event.systemPrompt ? undefined : { systemPrompt: result.prompt };
	});

	// ── Commands ───────────────────────────────────────────────────────────────

	pi.registerCommand("mimic", {
		description: "client-mimic: session-local use/on/off/prompt/update/reset; defaults edits the global template",
		getArgumentCompletions: (prefix: string) => {
			const isDefaults = prefix.startsWith("defaults ");
			const lead = isDefaults ? "defaults " : "";
			const local = isDefaults ? prefix.slice(lead.length) : prefix;
			const subs = isDefaults
				? ["status", "on", "off", "use", "list", "show", "update", "prompt", "reset"]
				: ["status", "on", "off", "use", "list", "show", "ids", "reset-ids", "reset-config", "update", "prompt", "defaults", "help"];
			const profiles = Object.keys(isDefaults ? loadConfig().profiles : cfg.profiles);
			const parts = local.split(/\s+/);
			let values: string[];
			if (parts.length <= 1) values = subs;
			else if (parts[0] === "use" || parts[0] === "show") values = [...profiles, "off"].map((p) => `${parts[0]} ${p}`);
			else if (parts[0] === "update") values = ["all", ...profiles].map((p) => `update ${p}`);
			else if (parts[0] === "reset-ids") values = ["all", ...IDENTITY_RESET_FIELDS].map((p) => `reset-ids ${p}`);
			else if (parts[0] === "prompt" && parts.length <= 2) values = ["off", "neutral", ...profiles].map((p) => `prompt ${p}`);
			else if (parts[0] === "prompt" && profiles.includes(parts[1])) values = ["inherit", "off", "neutral", "file"].map((m) => `prompt ${parts[1]} ${m}`);
			else return null;
			const items = values.map((value) => ({ value: lead + value, label: value })).filter((item) => item.value.startsWith(prefix));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/);
			const defaults = parts[0]?.toLowerCase() === "defaults";
			if (defaults) parts.shift();
			const sub = (parts.shift() ?? "").toLowerCase();
			const rest = parts;
			const restJoined = rest.join(" ").trim();
			const scope = defaults ? "global defaults (new sessions only)" : "current session";

			if (sub === "help") {
				ctx.ui.notify([
					"Ordinary /mimic commands affect only the current Pi conversation, including versions and prompts.",
					"/mimic status | list     show session config + global default selection",
					"/mimic on | off          session master switch",
					"/mimic use <profile>     activate codex | codex-lite | claude-code | antigravity | off in this session",
					"/mimic ids               show current session/thread/window/device IDs",
					"/mimic reset-ids [id ...]  reset selected conversation IDs only; config and profile selection are preserved",
					"  IDs: all | session_id | thread_id | parent_thread_id | window_id | first_window_id | previous_window_id | window_number | turn_id | installation_id | device_id | claude_session_id",
					"/mimic reset-config      copy global defaults into this session; keep identities",
					"/mimic show [profile]    print resolved session headers + body flags",
					"/mimic prompt            show session prompt settings",
					"/mimic prompt <off|neutral>  set this session's fallback prompt",
					"/mimic prompt <profile> <inherit|off|neutral|file> [path]  session profile prompt",
					"  file without a path uses the bundled prompt for codex, codex-lite or claude-code.",
					"/mimic update [name|all] refresh this session's npm-backed versions; Antigravity CLI is manual",
					"/mimic defaults [status|use <profile>|on|off|prompt ...|update [name|all]|reset]  edit global template only",
					"flag: --mimic <profile>  temporarily selects the startup conversation's profile in memory",
				].join("\n"), "info");
				return;
			}
			const mutation = ["on", "off", "enable", "disable", "use", "profile", "update", "reset-ids", "reset-config", "reset"].includes(sub)
				|| (sub === "prompt" && !!restJoined);
			const sessionIsIdle = () => ctx.isIdle() && !ctx.hasPendingMessages();
			if (commandBusy || (mutation && !defaults && !sessionIsIdle())) {
				ctx.ui.notify("client-mimic: wait for the current turn, queued messages, and configuration update to finish before changing settings.", "warning");
				return;
			}
			const key = sessionKey; // Never let an async registry reply write to a successor session.
			if (mutation && !defaults && (!key || ctx.sessionManager.getSessionId() !== key || identity.piSessionKey !== key)) {
				ctx.ui.notify("client-mimic: session changed or not initialized; run /reload before changing settings.", "error");
				return;
			}
			if (defaults && ["ids", "reset-ids", "reset-config"].includes(sub)) {
				ctx.ui.notify("Identity/reset-config commands are session-only. /mimic defaults reset resets just the global template.", "error");
				return;
			}
			if (mutation) commandBusy = true;
			try {
				if (!defaults && key && sessionIsIdle()) refresh();
				let selected = defaults ? loadConfig() : cfg;
				const canApplyToRuntime = () => !defaults && key === sessionKey && sessionIsIdle();
				const save = (patch: Partial<MimicConfig> | ((latest: MimicConfig) => Partial<MimicConfig>)) => {
					selected = defaults ? saveConfig(patch) : saveSessionConfig(key, patch);
					if (canApplyToRuntime()) {
						cfg = selected;
						configReady = true;
					}
				};
				const updated = () => {
					if (!canApplyToRuntime()) return;
					syncProviderWrappers(ctx);
					updateFooter(ctx);
				};
				const report = () => {
					const override = defaults ? undefined : launchProfile;
					const view = override === undefined ? selected : { ...selected, active: override };
					return [
						`scope: ${scope}`,
						...(!defaults ? [`pi_session: ${key || "(not started)"}`, `defaults active: ${loadConfig().active}`] : []),
						formatStatus(view, !defaults && key ? sessionConfigPath(key) : undefined),
						...(override === undefined ? [] : [`launch override: --mimic ${override} (saved active: ${selected.active})`]),
					].join("\n");
				};
				if (!sub || sub === "status" || sub === "list" || sub === "show") {
					if (sub === "show" && restJoined) showProfile(ctx, restJoined, selected);
					else ctx.ui.notify(report(), "info");
					return;
				}
				if (sub === "ids") { ctx.ui.notify(identitySummary(), "info"); return; }
				if (sub === "reset-config" || (defaults && sub === "reset")) {
					if (restJoined) { ctx.ui.notify(`Usage: /mimic ${defaults ? "defaults reset" : "reset-config"}`, "error"); return; }
					if (defaults) save(DEFAULT_CONFIG);
					else {
						cfg = selected = replaceSessionConfig(key, loadConfig());
						configReady = true;
						launchProfile = undefined;
					}
					updated();
					ctx.ui.notify(`client-mimic: ${scope} config reset; identities unchanged. active=${selected.active}`, "info");
					return;
				}
				if (sub === "reset-ids") {
					const selection = parseResetSelection(rest);
					if ("error" in selection) {
						ctx.ui.notify(`Usage: /mimic reset-ids [id ...]\n${selection.error}`, "error");
						return;
					}
					const next = rotateIdentityState(identity, selection.fields);
					const staged: CodexIdentityStore = { byPiSession: {} };
					persistIdentityState(staged, next);
					try {
						// Acquire the session config lock before replacing the IDs, so a
						// lock timeout cannot leave an otherwise avoidable partial reset.
						save(() => {
							saveIdentityStore(staged, undefined, { onlyKey: key, strict: true });
							identity = next;
							persistIdentityState(identityStore, next);
							// The empty patch deliberately preserves this session's complete
							// mimic configuration, including active profile and version pins.
							return {};
						});
					} catch (err) {
						const stage = identity === next ? "identities reset, but the session configuration save failed" : "IDs unchanged; could not save reset";
						ctx.ui.notify(`client-mimic: ${stage}: ${err instanceof Error ? err.message : String(err)}`, "error");
						return;
					}
					updated();
					ctx.ui.notify([
						`client-mimic: reset ${selection.label} for the current conversation only.`,
						"Current session mimic configuration and profile selection were preserved.",
						"Global defaults, other sessions' configurations/identities, and Pi chat history are unchanged.",
						identitySummary(next),
					].join("\n"), "info");
					return;
				}
				if (["on", "off", "enable", "disable"].includes(sub)) {
					if (restJoined) { ctx.ui.notify(`Usage: /mimic ${defaults ? "defaults " : ""}${sub}`, "error"); return; }
					save({ enabled: sub === "on" || sub === "enable" });
					updated();
					const active = defaults ? selected.active : effectiveActive();
					ctx.ui.notify(`client-mimic ${scope}: enabled=${selected.enabled}, active=${active}`, "info");
					return;
				}
				if (sub === "use" || sub === "profile") {
					const target = restJoined.toLowerCase();
					if (!target) { ctx.ui.notify(`Usage: /mimic ${defaults ? "defaults " : ""}use <${[...Object.keys(selected.profiles), "off"].join("|")}>`, "error"); return; }
					save((latest) => {
						if (target !== "off" && !Object.hasOwn(latest.profiles, target)) {
							throw new Error(`Unknown profile "${target}". Available: ${Object.keys(latest.profiles).join(", ")}, off`);
						}
						return { active: target, enabled: target === "off" ? latest.enabled : true };
					});
					if (!defaults) launchProfile = undefined;
					updated();
					const profile = target === "off" ? undefined : selected.profiles[target];
					ctx.ui.notify(`client-mimic ${scope}: active=${target}${profile ? ` (${profile.label} v${profile.version})` : ""}`, "info");
					return;
				}
				if (sub === "update") {
					ctx.ui.notify(`client-mimic: querying npm registry for ${scope}…`, "info");
					const results = await updateVersions(selected, restJoined || undefined, ctx.signal);
					if (results.some((r) => r.changed)) save((latest) => applyVersionUpdates(latest, results));
					updated();
					ctx.ui.notify(`client-mimic ${scope} update results:\n${formatUpdateResults(results)}`, results.some((r) => r.error) ? "warning" : "info"); return;
				}
				if (sub === "prompt") {
					const tokens = rest.map((t) => t.toLowerCase());
					if (!restJoined) {
						ctx.ui.notify(`${report()}\nPrompt settings belong to ${scope}. Use /mimic ${defaults ? "defaults " : ""}prompt <off|neutral|profile ...>.`, "info"); return;
					}
					if (selected.profiles[tokens[0]]) {
						const profileKey = tokens[0]; const mode = tokens[1];
						if (!["inherit", "off", "neutral", "file"].includes(mode)) { ctx.ui.notify(`Usage: /mimic ${defaults ? "defaults " : ""}prompt ${profileKey} <inherit|off|neutral|file> [path]`, "error"); return; }
						if (mode !== "file" && tokens.length > 2) { ctx.ui.notify("Only file prompt mode accepts a path.", "error"); return; }
						const file = rest.slice(2).join(" ").trim();
						if (mode === "file" && !file && !bundledPromptPath(profileKey)) {
							ctx.ui.notify(`No bundled prompt for ${profileKey}. Specify a file path.`, "error"); return;
						}
						save((latest) => {
							const prev = latest.profiles[profileKey];
							if (!prev) throw new Error(`Profile "${profileKey}" no longer exists.`);
							const spec: SystemPromptSpec = mode === "file"
								? { mode: "file", file: file || undefined, apply: prev.systemPrompt.apply ?? "replace" }
								: { mode: mode as SystemPromptSpec["mode"] };
							return { profiles: { ...latest.profiles, [profileKey]: { ...prev, systemPrompt: spec } } };
						});
						updated(); ctx.ui.notify(`client-mimic ${scope}: ${profileKey} prompt=${describeSystemPrompt(selected.profiles[profileKey].systemPrompt, profileKey)}`, "info"); return;
					}
					if (!["off", "neutral"].includes(tokens[0]) || tokens.length !== 1) { ctx.ui.notify("Usage: /mimic prompt <off|neutral> or /mimic prompt <profile> <mode> [path]", "error"); return; }
					save({ systemPrompt: { mode: tokens[0] as "off" | "neutral" } }); updated();
					ctx.ui.notify(`client-mimic ${scope}: fallback prompt=${tokens[0]}`, "info"); return;
				}
				ctx.ui.notify(`Unknown /mimic subcommand: ${sub}. Try /mimic help`, "error");
			} catch (err) {
				ctx.ui.notify(`client-mimic ${scope}: could not complete operation: ${err instanceof Error ? err.message : String(err)}`, "error");
			} finally {
				if (mutation) commandBusy = false;
			}
		},
	});

	function identitySummary(ids = identity): string {
		return [
			`pi_session_id (storage key): ${ids.piSessionKey}`,
			`codex session_id: ${ids.sessionId}`,
			`thread_id: ${ids.threadId}`,
			`parent_thread_id: ${ids.parentThreadId ?? "(none)"}`,
			`window_id: ${ids.windowId}`,
			`first_window_id: ${ids.firstWindowId}`,
			`previous_window_id: ${ids.previousWindowId ?? "(none)"}`,
			`window_number: ${ids.windowNumber}`,
			`turn_id: ${ids.turnId}`,
			`installation_id: ${ids.installationId}`,
			`claude session_id: ${ids.claudeSessionId}`,
			`device_id: ${ids.deviceId}`,
		].join("\n");
	}

	function showProfile(ctx: ExtensionContext, key: string, config = cfg) {
		const profile = config.profiles[key.toLowerCase()];
		if (!profile) {
			ctx.ui.notify(`Unknown profile "${key}". Available: ${Object.keys(config.profiles).join(", ")}`, "error");
			return;
		}
		const tctx = templateCtx(profile);
		const lines: string[] = [`${key} — ${profile.label} v${profile.version}`];
		if (profile.npmPackage) lines.push(`npm: ${profile.npmPackage}`);
		lines.push("headers:");
		const headers: Record<string, string | null | undefined> = {};
		rewriteHeaders(headers, profile, tctx, true);
		for (const [name, value] of Object.entries(headers)) {
			lines.push(`  ${name}: ${value ?? "(deleted)"}`);
		}
		if (profile.stripHeaders.length) lines.push(`strip: ${profile.stripHeaders.join(", ")}`);
		const bodyKeys = Object.keys(profile.bodyPatch);
		if (bodyKeys.length) lines.push(`bodyPatch: ${JSON.stringify(profile.bodyPatch)}`);
		lines.push(`ensureMetadataUserId: ${profile.ensureMetadataUserId}`);
		lines.push(`prependBillingSystem: ${profile.prependBillingSystem}`);
		lines.push(`ensureCodexIdentity: ${profile.ensureCodexIdentity}`);
		lines.push(`codexResponsesLite: ${profile.codexResponsesLite}`);
		lines.push(`resolved session_id: ${headerSessionId(profile)}`, identitySummary());
		const varKeys = Object.keys(profile.templateVars);
		if (varKeys.length) lines.push(`templateVars: ${JSON.stringify(profile.templateVars)}`);
		lines.push(`systemPrompt: ${describeSystemPrompt(profile.systemPrompt, key.toLowerCase())}`);
		ctx.ui.notify(lines.join("\n"), "info");
	}
}
