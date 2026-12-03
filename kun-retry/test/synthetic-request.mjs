import { registerRequest } from "../../shared/request-control.ts";

/** Synthetic transport boundary for prototype-only fixtures; never patches agent.abort. */
export function registerSyntheticRequest(session, { parent = new AbortController(), onAbort = () => {} } = {}) {
	const child = new AbortController();
	const cancelFromParent = () => child.abort(parent.signal.reason);
	if (parent.signal.aborted) cancelFromParent();
	else parent.signal.addEventListener("abort", cancelFromParent, { once: true });
	session.agent.signal = parent.signal;
	const unregister = registerRequest(session.sessionManager, {
		parentSignal: parent.signal,
		signal: child.signal,
		abort() { onAbort(); child.abort(); },
	});
	return {
		parent, signal: child.signal,
		cleanup() { unregister(); parent.signal.removeEventListener("abort", cancelFromParent); },
	};
}
