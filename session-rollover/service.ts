import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const REGISTRY_KEY = Symbol.for("pi.client-mimic.rewrite-service-registry");
const SERVICE_VERSION = 1;

// client-mimic is optional. Resolve the current service on every call, including after /reload.
interface RewriteService {
	version?: unknown;
	activeProfile?: () => string | null;
	ownsSession?: (owner: object) => boolean;
	rotateSessionIdentity?: (owner: object) => { rotated: boolean; reason?: string };
}

type RotateOutcome = { rotated: true } | { rotated: false; reason: string };

export function rotateRemoteIdentity(manager: ExtensionContext["sessionManager"]): RotateOutcome {
	try {
		const holder = globalThis as Record<symbol, unknown>;
		if (!(REGISTRY_KEY in holder)) return { rotated: false, reason: "client-mimic 未安装或未发布服务" };
		const registry = holder[REGISTRY_KEY];
		if (!(registry instanceof Map)) return { rotated: false, reason: "client-mimic 服务注册表不可用" };

		const service: RewriteService | undefined = registry.get(manager.getSessionId());
		if (!service || service.version !== SERVICE_VERSION) return { rotated: false, reason: "client-mimic 服务版本不兼容" };
		if (
			typeof service.rotateSessionIdentity !== "function"
			|| typeof service.ownsSession !== "function"
			|| typeof service.activeProfile !== "function"
		) {
			return { rotated: false, reason: "client-mimic 版本过旧，无法核实会话归属（请 /reload）" };
		}
		// The session ID alone is not unique across live manager instances.
		if (!service.ownsSession(manager)) return { rotated: false, reason: "client-mimic 服务不属于当前会话实例" };
		if (!service.activeProfile()) return { rotated: false, reason: "client-mimic 未启用有效的 profile" };

		const outcome = service.rotateSessionIdentity(manager);
		if (!outcome?.rotated) return { rotated: false, reason: outcome?.reason ?? "轮换未生效" };
		return { rotated: true };
	} catch (error) {
		return { rotated: false, reason: error instanceof Error ? error.message : String(error) };
	}
}
