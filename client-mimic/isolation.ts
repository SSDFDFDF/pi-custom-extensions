/**
 * Independent-identity policy published by session-rollover.
 *
 * session-rollover exists because a gateway meters a conversation by the client
 * session id. Forks and subagents used to inherit the parent's `session_id`, so
 * every child was charged to the parent's quota and a child rotation could drag
 * the parent along. While session-rollover is enabled, client-mimic therefore
 * refuses to inherit: each Pi conversation gets its own independent root.
 *
 * Two independent signals are honored, because a subagent may live in another
 * process than the session that enabled the switch:
 *
 * - the persisted `session-rollover.config.json` (`globalEnabled`), read here so
 *   a fresh process needs no event bus; and
 * - the toggle bus event, so an already running conversation detaches
 *   immediately when the switch flips on.
 *
 * Turning the switch off never re-attaches a conversation: an independent root
 * stays independent.
 *
 * The channel name and payload shape are duplicated from
 * `../shared/session-limit.ts` on purpose: client-mimic stays installable on its
 * own, without the shared directory. `isolation.test.ts` asserts they match, so
 * the copies cannot drift apart silently.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./config.ts";

/** Must equal `SESSION_LIMIT_TOGGLE` in `../shared/session-limit.ts`. */
export const SESSION_LIMIT_TOGGLE = "session-rollover:toggle:v1";

/** Must equal `SessionLimitToggle` in `../shared/session-limit.ts`. */
export interface SessionLimitToggle {
	manager: object;
	enabled: boolean;
	globalEnabled: boolean;
}

export const ROLLOVER_CONFIG_FILE = "session-rollover.config.json";

/**
 * True when every session in this agent directory must own an independent
 * identity. A missing, unreadable or malformed config counts as disabled, which
 * matches how session-rollover itself falls back to its defaults.
 */
export function rolloverGloballyEnabled(): boolean {
	try {
		const raw: unknown = JSON.parse(readFileSync(join(agentDir(), ROLLOVER_CONFIG_FILE), "utf8"));
		return !!raw && typeof raw === "object" && !Array.isArray(raw)
			&& (raw as { globalEnabled?: unknown }).globalEnabled === true;
	} catch {
		return false;
	}
}

/**
 * Track global opt-in only. A local (or legacy, unscoped) toggle must not
 * permanently alter an inherited conversation.
 * Subscribed once per extension instance, before any session starts, so a toggle
 * emitted by another extension's `session_start` is never missed. Hosts without
 * an event bus simply rely on the persisted switch.
 */
export function createIsolationToggleTracker(
	subscribe: ((channel: string, handler: (data: unknown) => void) => unknown) | undefined,
	onEnabled: (manager: object) => void,
): { isEnabled: (manager: object) => boolean } {
	const enabled = new WeakSet<object>();
	subscribe?.(SESSION_LIMIT_TOGGLE, (data) => {
		const toggle = data as SessionLimitToggle | undefined;
		if (!toggle?.manager || typeof toggle.manager !== "object") return;
		if (toggle.enabled === true && toggle.globalEnabled === true) {
			enabled.add(toggle.manager);
			onEnabled(toggle.manager);
		} else {
			enabled.delete(toggle.manager);
		}
	});
	return { isEnabled: (manager: object) => enabled.has(manager) };
}
