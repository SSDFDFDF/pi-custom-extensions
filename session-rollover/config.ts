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
	"补充一点：改动尽量小步推进，别顺手改无关文件，按原计划继续。",
	"对了，每改完一块先跑一下相关的检查或测试，确认没弄坏再继续。",
	"我补充一句，保持现有的代码风格和接口兼容，拿不准的地方先看现有实现。",
	"不用停下来等我确认，方向没问题就按原计划继续往下推进。",
	"注意别引入多余依赖，能复用项目里现有的工具函数就复用。",
	"进展可以，继续推进；遇到报错优先看最新一次的输出定位原因。",
	"提醒一下，控制改动范围，能小改就别大改，注释保持简洁。",
	"继续干，不用每步都停下来汇报细节，把这块做完一起说结果就行。",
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
