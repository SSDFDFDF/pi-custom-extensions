import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

interface RolloverConfig {
	globalEnabled: boolean;
	/** 远端声明的调用上限；本地确认达到后，命中错误时先压缩再接续。 */
	callLimit: number;
	/** 本地估算达到该 token 数时，命中上限错误后先压缩再接续。 */
	compactAtTokens: number;
	/** 未收到有效回复期间最多接续几次；有效文本或工具调用会重置。 */
	maxContinuations: number;
	/** 是否拦截 Pi 在同一会话 ID 下触发的自动压缩，避免助手轮数骤降。 */
	blockAutoCompaction: boolean;
	/** 压缩后将前序详细历史打包为本地参考文件，出站只传摘要与文件路径。 */
	packCompactedHistoryToFile: boolean;
	/** 防单轮 user 保护：在撞上限前自动随机插一句用户补充，避免远端会话只有 1 轮 user。 */
	interjection: {
		enabled: boolean;
		minTurns: number;
		maxTurns: number;
		minTokens: number;
		maxTokens: number;
		chance: number;
		maxPerIdentity: number;
		prompts: string[];
	};
	/** 是否在 UI 上提示每一次轮换。 */
	notify: boolean;
}

export const DEFAULT_CONFIG: Readonly<RolloverConfig> = {
	globalEnabled: false,
	callLimit: 100,
	compactAtTokens: 240_000,
	maxContinuations: 3,
	blockAutoCompaction: true,
	packCompactedHistoryToFile: true,
	interjection: {
		enabled: true,
		minTurns: 12,
		maxTurns: 28,
		minTokens: 60_000,
		maxTokens: 130_000,
		chance: 1,
		maxPerIdentity: 2,
		prompts: [],
	},
	notify: true,
};

function randInt(min: number, max: number): number {
	const lo = Math.min(min, max);
	const hi = Math.max(min, max);
	return lo + Math.floor(Math.random() * (hi - lo + 1));
}

export interface InterjectionPlan {
	targetTurns: number;
	targetTokens: number;
}

/** Draw random thresholds for BOTH turns and tokens; whichever is hit first triggers. */
export function rollInterjectionPlan(cfg: RolloverConfig["interjection"]): InterjectionPlan {
	return {
		targetTurns: randInt(Math.max(1, cfg.minTurns), Math.max(1, cfg.maxTurns)),
		targetTokens: randInt(Math.max(1000, cfg.minTokens), Math.max(1000, cfg.maxTokens)),
	};
}

/** Push both targets further out after a skip or an injection. */
export function advanceInterjectionPlan(plan: InterjectionPlan, cfg: RolloverConfig["interjection"]): void {
	plan.targetTurns += randInt(Math.max(1, cfg.minTurns), Math.max(1, cfg.maxTurns));
	plan.targetTokens += randInt(Math.max(1000, cfg.minTokens), Math.max(1000, cfg.maxTokens));
}

export function pickInterjectionPrompt(cfg: RolloverConfig["interjection"], lastPrompt?: string): string {
	const pool = cfg.prompts.length > 0 ? cfg.prompts : DEFAULT_INTERJECTION_PROMPTS;
	const choices = pool.length > 1 ? pool.filter(p => p !== lastPrompt) : pool;
	return choices[Math.floor(Math.random() * choices.length)] ?? pool[0];
}

export const DEFAULT_INTERJECTION_PROMPTS: readonly string[] = [
	// 随口短句：不布置任何新任务，纯粹让它接着推进
	"继续就行。",
	"进展还行，保持这个节奏继续。",
	"嗯，接着往下做。",
	"好，继续吧。",
	"没问题，接着推进。",
	"行，你继续。",
	"了解，接着来。",
	"哦哦，那你接着弄。",
	"嗯嗯，继续。",
	// 明确“无新要求”：模型不会因为插话去改方向、翻文件或跑额外检查
	"我这边没新补充，你按原计划继续。",
	"没有别的要求，还是按原计划来。",
	"我没什么要改的，你照原来的安排继续。",
	"这条你不用特意处理，接着做你手上的事就行。",
	"不用管我这条消息，按你原来的步骤往下走。",
	"我这条不是让你改方向，接着刚才的思路往下做就行。",
	"继续保持原计划，不用因为我这条消息停下。",
	// 人还在场/挂机陪伴：不会让它停下来等确认
	"我还在看着，不用停下来问我，继续往下做。",
	"我暂时没空回消息，你按原计划自己往下推进。",
	"我先去忙点别的，你接着干，不用等我。",
	"你安心往下做，也不用专门等我回复。",
	"我过一会儿再来看，你先按现在的安排往下做。",
	"我暂时不打扰，你按原计划推进就好。",
	// 平稳接续：强调方向不用变、把剩下的做完
	"接下来的步骤照原计划走，不用变。",
	"照刚才的节奏继续，后面几步接着做完。",
	"接着往下做，后面几步还是照原计划来。",
	"思路不用换，接着把剩下几步做完。",
	"好，收到，后面按原计划接着来。",
	"嗯行，你手头做到哪就接着哪，继续。",
	"继续原来的步骤，我这边不加别的要求。",
	"我没补充了，把当前这件事继续做下去。",
	"状态不错，照现在这样接着往下走就行。",
];

export function resolveConfigPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	return join(agentDir, "session-rollover.config.json");
}

function positiveInt(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

// Only a missing file is equivalent to an empty one. Writes must reject malformed input.
function readRawConfig(path: string): Record<string, unknown> {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const raw = JSON.parse(text);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("配置应为 JSON 对象");
	return raw;
}

export function saveGlobal(path: string, enabled: boolean): void {
	const raw = readRawConfig(path);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		const json = JSON.stringify({ ...raw, globalEnabled: enabled }, null, 2);
		writeFileSync(tmp, `${json}\n`, { flag: "wx", mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}


function loadInterjection(value: unknown): RolloverConfig["interjection"] {
	const d = DEFAULT_CONFIG.interjection;
	const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
	const chanceNum = Number(raw.chance);
	const chance = Number.isFinite(chanceNum) && chanceNum >= 0 && chanceNum <= 1 ? chanceNum : d.chance;
	const minTurns = positiveInt(raw.minTurns, d.minTurns);
	const maxTurns = Math.max(minTurns, positiveInt(raw.maxTurns, d.maxTurns));
	const minTokens = positiveInt(raw.minTokens, d.minTokens);
	const maxTokens = Math.max(minTokens, positiveInt(raw.maxTokens, d.maxTokens));
	return {
		enabled: raw.enabled !== false,
		minTurns,
		maxTurns,
		minTokens,
		maxTokens,
		chance,
		maxPerIdentity: raw.maxPerIdentity !== undefined && Number.isFinite(Number(raw.maxPerIdentity)) && Number(raw.maxPerIdentity) >= 0 ? Math.floor(Number(raw.maxPerIdentity)) : d.maxPerIdentity,
		prompts: Array.isArray(raw.prompts)
			? raw.prompts.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map(p => p.trim()).slice(0, 200)
			: [],
	};
}

export function loadConfig(path: string): RolloverConfig {
	try {
		const raw = readRawConfig(path);
		return {
			globalEnabled: raw.globalEnabled === true,
			callLimit: positiveInt(raw.callLimit, DEFAULT_CONFIG.callLimit),
			compactAtTokens: positiveInt(raw.compactAtTokens, DEFAULT_CONFIG.compactAtTokens),
			maxContinuations: positiveInt(raw.maxContinuations, DEFAULT_CONFIG.maxContinuations),
			blockAutoCompaction: typeof raw.blockAutoCompaction === "boolean" ? raw.blockAutoCompaction : DEFAULT_CONFIG.blockAutoCompaction,
			packCompactedHistoryToFile: typeof raw.packCompactedHistoryToFile === "boolean" ? raw.packCompactedHistoryToFile : DEFAULT_CONFIG.packCompactedHistoryToFile,
			interjection: loadInterjection(raw.interjection),
			notify: typeof raw.notify === "boolean" ? raw.notify : DEFAULT_CONFIG.notify,
		};
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}
