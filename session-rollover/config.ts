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
	// 随口短句型：确认方向、让它接着干
	"嗯方向没问题，继续就行。",
	"看着可以，接着往下弄。",
	"可以，按这个思路来。",
	"行，你继续，我忙别的去了。",
	"进展还行，保持这个节奏继续。",
	"继续继续，我过会儿再来看结果。",
	"先这样，接着把后面几步做完。",
	// 自主推进型：别卡住等我回复
	"我这边不方便一直盯着，小问题你自己拿主意，不用每步都问我。",
	"不用停下来等我回复，按你的判断往下推进就行。",
	"拿不准的小地方你自己权衡一下选个稳妥的，别专门卡住问我。",
	"方向上的事你看着办，把活干完就行，不用每一步都停下来汇报。",
	"卡壳的话先换个思路看看，别在原地反复试同一个改法。",
	"前面已经试过不行的路子就别再走第二遍了，换个方向。",
	// 范围与稳妥型：别乱动无关的东西
	"对了，跟眼前这事无关的先别顺手改，免得引入新问题。",
	"别贪多，先把手上这一块弄利索再说别的。",
	"改之前想清楚原来的逻辑是干嘛的，别误伤已有功能。",
	"改动尽量克制一点，没必要重构的地方就先不动。",
	"先求稳，别为了图快把该有的校验和边界处理省掉。",
	"注意下异常情况怎么处理，别只写了正常路径。",
	// 验证与质量型：顺手确认，但不停工
	"顺手验证一下刚弄完的部分，确认没问题就接着往下。",
	"改完顺手跑一下相关的检查或测试，绿了接着干。",
	"回头扫一眼刚改的那几处，确认没留半截代码或调试用的临时代码。",
	"核心逻辑优先，先把主流程跑通，边边角角的优化放后面。",
	"能复用项目里现成的东西就别新造轮子，省得后面维护麻烦。",
	// 收尾习惯型：自然细节
	"临时加来调试的东西，用完记得清理干净。",
	"注释简明一点就行，写清楚为什么这么做，别堆废话。",
	"操作文件和跑命令时留意下当前目录，别改错了地方。",
	"手上这一步做完记得确认结果是真生效了，再进入下一步。",
	"汇报不用太啰嗦，把关键结果和有没有遗留问题说清楚就行。",
	"做完一块顺手回头看一眼效果，别闷头一直往前赶。",
	"看一眼实际运行结果对不对，别只看命令没报错就以为成了。",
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
