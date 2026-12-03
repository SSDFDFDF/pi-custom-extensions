/** Stall cancellation stops only the owning provider stream. User abort is NEVER patched. */
import { abortRequest, canAbortRequest } from "../shared/request-control.ts";
import { installRequestRuntime } from "../shared/request-runtime.ts";
import { installSessionRegistry, resolveSession } from "./session-registry.ts";

export type SoftAbortMode = "direct" | "unavailable";
export interface SoftAbortInstallResult { installed: boolean; reason?: string }

export function installSoftAbortPatch(agentSessionClass: unknown): SoftAbortInstallResult {
	const registry = installSessionRegistry(agentSessionClass);
	if (!registry.installed) return registry;
	return installRequestRuntime(agentSessionClass);
}

export function canSoftAbort(manager: object | undefined): boolean {
	const session = resolveSession(manager);
	const parentSignal = session?.agent?.signal;
	return !!session && !!parentSignal && !session._agentRunAbortRequested && !session.isCompacting &&
		session.isStreaming !== false && canAbortRequest(manager, parentSignal);
}

/** No deferred/global armed flag and no hard-abort fallback: unknown ownership fails closed. */
export function beginSoftAbort(manager: object | undefined): SoftAbortMode {
	if (!canSoftAbort(manager)) return "unavailable";
	return abortRequest(manager);
}
