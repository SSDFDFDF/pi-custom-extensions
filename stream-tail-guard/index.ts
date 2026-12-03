/** Request-scoped transport protection. Final message validity belongs to Pi's adapters. */
import { AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindRequestMiddleware, installRequestRuntime, type MiddlewareBinding } from "../shared/request-runtime.ts";
import { loadConfig, normalizeConfig, requestPolicy, saveConfig, type GuardConfig } from "./config.ts";
import { createGuardedFetch, type GuardOutcome } from "./fetch-guard.ts";

const OWNER = Symbol.for("stream-tail-guard.middleware");
const PREFIX = "stream-tail-guard:";
const HISTORY_LIMIT = 40;
interface RequestRecord {
	id: string;
	at: string;
	provider: string;
	api: string;
	model: string;
	durationMs: number;
	stopReason?: string;
	rawStopReason?: string;
	httpAttempts: number;
	lastHttpStatus?: number;
	cancellationSource?: "user" | "watchdog" | "adapter";
	transport?: GuardOutcome;
}

export default function streamTailGuard(pi: ExtensionAPI): void {
	const installation = installRequestRuntime(AgentSession);
	let cfg: GuardConfig;
	let configError: string | undefined;
	try { cfg = loadConfig(); }
	catch (error) {
		cfg = normalizeConfig({ enabled: false });
		configError = error instanceof Error ? error.message : "configuration could not be loaded";
	}
	let binding: MiddlewareBinding | undefined;
	let manager: object | undefined;
	let generation = 0;
	let ui: ExtensionContext["ui"] | undefined;
	const recent: RequestRecord[] = [];
	let inspected = 0;
	let closed = 0;
	let failures = 0;

	function notify(text: string, level: "info" | "warning" | "error" = "info"): void {
		try { ui?.notify(text, level); } catch { /* Stale UI never interrupts requests. */ }
	}
	function bind(ctx: ExtensionContext): void {
		binding?.dispose();
		const current = ++generation;
		manager = ctx.sessionManager;
		ui = ctx.ui;
		binding = bindRequestMiddleware(manager, OWNER, (model, options, scope) => {
			const snapshot = cfg;
			const policy = requestPolicy(snapshot, model);
			if (!policy) return {};
			const started = Date.now();
			// Independent cleanup signal: settling an adapter must release abandoned
			// HTTP readers without changing its logical request/agent signal.
			const transportLifetime = new AbortController();
			let httpAttempts = 0;
			let lastHttpStatus: number | undefined;
			let transport: GuardOutcome | undefined;
			const baseFetch = options.fetch ?? globalThis.fetch;
			const guarded = createGuardedFetch(async (input, init) => {
				httpAttempts++;
				const response = await baseFetch(input, init);
				lastHttpStatus = response.status;
				return response;
			}, {
				...policy, signal: transportLifetime.signal,
				onEnd(outcome) {
					transport = { ...outcome, ...(outcome.finishReason ? { finishReason: outcome.finishReason.slice(0, 120) } : {}) };
				},
			});
			const complete = (stopReason?: string, rawStopReason?: string) => {
				if (current !== generation || scope.manager !== manager) return;
				const cancellationSource = scope.parentSignal.aborted ? "user" : scope.signal.aborted ? "watchdog" :
					transport?.reason === "cancelled" ? "adapter" : undefined;
				const entry: RequestRecord = {
					id: scope.id, at: new Date(started).toISOString(), provider: model.provider,
					api: model.api, model: model.id, durationMs: Date.now() - started,
					stopReason, rawStopReason: rawStopReason?.slice(0, 120), httpAttempts, lastHttpStatus, transport,
					...(cancellationSource ? { cancellationSource } : {}),
				};
				inspected++;
				if (transport?.reason === "terminal" || transport?.reason === "tail-idle") closed++;
				if (stopReason === "error" || stopReason === "aborted") failures++;
				recent.push(entry);
				if (recent.length > HISTORY_LIMIT) recent.shift();
				// No prompts, response text, tool arguments, credentials or upstream error bodies.
				try { pi.appendEntry("stream_tail_guard_request", entry); } catch { /* Persistence is observational. */ }
				if (snapshot.notify && (transport?.reason === "terminal" || transport?.reason === "tail-idle")) {
					notify(`${PREFIX} ${model.provider}/${model.api}: ${transport.reason}, result=${stopReason ?? "unknown"}`);
				}
			};
			return {
				options: { ...options, fetch: guarded },
				onResult(message) { complete(message.stopReason, message.rawStopReason); },
				onError() { complete(scope.parentSignal.aborted ? "aborted" : "error"); },
				onSettled() { transportLifetime.abort(new Error("Provider response processing finished")); },
			};
		});
		if (!installation.installed || !binding.installed || configError) {
			notify(`${PREFIX} ${configError ?? binding.reason ?? installation.reason}`, "warning");
		}
	}

	pi.on("session_start", (_event, ctx) => { bind(ctx); });
	pi.on("session_shutdown", () => {
		generation++;
		binding?.dispose();
		binding = undefined;
		manager = undefined;
		ui = undefined;
	});

	function status(): string {
		const tail = Object.entries(cfg.tailProviders).map(([provider, policy]) => `${provider}=${policy.idleMs}/${policy.maxMs}ms`);
		return [
			`${PREFIX} ${cfg.enabled ? "on" : "off"} · request middleware=${binding?.installed ? "bound" : "unavailable"}`,
			`apis: ${cfg.apis.join(", ") || "(none)"}`,
			`providers: ${cfg.providers.join(", ") || "all supported session requests"}; skipped: ${cfg.skipProviders.join(", ") || "(none)"}`,
			`tail waiting: ${tail.join(", ") || "off (protocol terminals only)"}`,
			`requests: ${inspected}; early closes: ${closed}; errors/aborts: ${failures}; max event: ${cfg.maxEventBytes} bytes`,
			`scope: active conversation requests; summaries, cache warming and direct external calls pass through`,
			...(configError ? [`configuration error: ${configError}`] : []),
			...(!binding?.installed ? [`binding: ${binding?.reason ?? installation.reason ?? "session not started"}`] : []),
		].join("\n");
	}
	function persist(patch: Partial<GuardConfig>): void {
		cfg = saveConfig(patch);
		configError = undefined;
	}

	pi.registerCommand("stream-guard", {
		description: "Stream guard: status | on | off | notify on/off | tail <provider> off/<idleMs> [maxMs] | trace [clear] | reload",
		handler: async (args, ctx) => {
			ui = ctx.ui;
			const [command = "status", value, idle, maximum, ...extra] = args.trim() ? args.trim().split(/\s+/) : [];
			try {
				switch (command) {
					case "status":
						notify(status(), configError || !binding?.installed ? "warning" : "info"); return;
					case "on":
					case "off":
						if (value !== undefined) throw new Error(`usage: /stream-guard ${command}`);
						persist({ enabled: command === "on" });
						notify(`${PREFIX} ${command}; applies to new requests`); return;
					case "notify":
						if ((value !== "on" && value !== "off") || idle !== undefined) throw new Error("usage: /stream-guard notify on|off");
						persist({ notify: value === "on" }); notify(`${PREFIX} notify=${value}`); return;
					case "tail": {
						if (!value || !idle || extra.length || (idle === "off" && maximum !== undefined)) {
							throw new Error("usage: /stream-guard tail <provider> off|<idleMs> [maxMs]");
						}
						const tailProviders = { ...cfg.tailProviders };
						if (idle === "off") delete tailProviders[value];
						else {
							if (!/^\d+$/.test(idle) || (maximum !== undefined && !/^\d+$/.test(maximum))) throw new Error("tail times must be integer milliseconds");
							tailProviders[value] = { idleMs: Number(idle), maxMs: maximum === undefined ? Math.max(10_000, Number(idle)) : Number(maximum) };
						}
						persist({ tailProviders });
						notify(`${PREFIX} tail ${value}=${idle === "off" ? "off" : `${cfg.tailProviders[value]!.idleMs}/${cfg.tailProviders[value]!.maxMs}ms`}; applies to new requests`); return;
					}
					case "reload": {
						const next = loadConfig();
						cfg = next; configError = undefined;
						notify(`${PREFIX} configuration reloaded; applies to new requests`); return;
					}
					case "trace":
						if (value === "clear") { recent.length = 0; notify(`${PREFIX} recent trace cleared`); return; }
						if (value !== undefined) throw new Error("usage: /stream-guard trace [clear]");
						notify(recent.length ? recent.map(entry => {
							const transport = entry.transport;
							return `${entry.id} ${entry.provider}/${entry.model} ${entry.api}: ${transport?.reason ?? "HTTP guard not observed"} → ${entry.stopReason ?? "unknown"}${entry.rawStopReason ? ` (${entry.rawStopReason})` : ""}; ${entry.durationMs}ms; HTTP=${entry.lastHttpStatus ?? "none"}, attempts=${entry.httpAttempts}${entry.cancellationSource ? `, cancellation=${entry.cancellationSource}` : ""}${transport ? `, events=${transport.events}, invalid-finish=${transport.invalidFinishReasons}, partial=${transport.pendingEvent}` : ""}`;
						}).join("\n") : `${PREFIX} no completed requests`); return;
					default:
						throw new Error("usage: /stream-guard status|on|off|notify|tail|trace|reload");
				}
			} catch (error) {
				notify(`${PREFIX} ${error instanceof Error ? error.message : "operation failed"}`, "warning");
			}
		},
	});
}
