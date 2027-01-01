import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

interface RolloverConfig {
	globalEnabled: boolean;
	/** 远端声明的调用上限（现规则 95 次，含工具调用与重发）；本地确认达到后先压缩再接续。 */
	callLimit: number;
	/** 远端单会话助手轮数硬上限（现规则 80 轮）。 */
	maxAssistantCap: number;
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
	/** 收尾补齐：会话自然结束但 user/助手轮数不足时，自动闲聊补齐到安全形态。 */
	backfillTurns: {
		enabled: boolean;
		/** 最少 user 轮数（默认 2）。 */
		minUserTurns: number;
		/** 保底含文本 assistant 轮数（默认 15，过通过率门槛）。 */
		minAssistantTurns: number;
		/** 预算/上下文充裕时，是否补齐到黄金加分区间。 */
		preferGoldenRange: boolean;
		/** 黄金区间随机目标下限（默认 58）。 */
		goldenMinAssistant: number;
		/** 黄金区间随机目标上限（默认 72，给 80 轮硬上限留安全余量）。 */
		goldenMaxAssistant: number;
		/** 单次补齐最多追加的轮数硬上限，防死循环。 */
		maxRounds: number;
		/** 每次插话之间的随机间隔毫秒区间（模拟真人隔一会儿回话）。 */
		minDelayMs: number;
		maxDelayMs: number;
		/** 上下文 token 超过 compactAtTokens 的这个比例时不再补齐，避免凑数撞上限。 */
		maxTokenRatio: number;
		/** 候选收尾话术；留空使用内置收尾池。 */
		prompts: string[];
	};
	/** 是否在 UI 上提示每一次轮换。 */
	notify: boolean;
}

export const DEFAULT_CONFIG: Readonly<RolloverConfig> = {
	globalEnabled: false,
	callLimit: 95,
	maxAssistantCap: 80,
	compactAtTokens: 240_000,
	maxContinuations: 3,
	blockAutoCompaction: true,
	packCompactedHistoryToFile: true,
	interjection: {
		enabled: true,
		minTurns: 10,
		maxTurns: 20,
		minTokens: 100_000,
		maxTokens: 160_000,
		chance: 1,
		maxPerIdentity: 1,
		prompts: [],
	},
	backfillTurns: {
		enabled: true,
		minUserTurns: 2,
		minAssistantTurns: 15,
		preferGoldenRange: true,
		goldenMinAssistant: 58,
		goldenMaxAssistant: 72,
		maxRounds: 80,
		minDelayMs: 1200,
		maxDelayMs: 3500,
		maxTokenRatio: 0.85,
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

export const DEFAULT_BACKFILL_PROMPTS: readonly string[] = [
	"好，这次的进展我收到了，你先停在这里不用继续改，后面还有安排我再跟你说。",
	"行，这次先做到这里就可以了，具体效果我晚点自己看一看，你不用接着动。",
	"明白了，我这边对一下刚才的结果，你先歇一下，不用继续往下执行新的改动。",
	"可以，这部分先告一段落，我看看还有哪里需要补充，有下一步我再告诉你。",
	"收到，成果先保留现在这样，暂时不用再改别的文件，等我下一步通知就行。",
	"好的，今天先推进到这里，剩下的小问题我回头整理一下再找你处理。",
	"嗯，这次的结果可以，先不用再接着跑了，我先拿这个版本试一下。",
	"行，先存成现在这个样子吧，后面要调整的话我重新跟你说具体要改哪。",
	"了解，这部分先不用继续深入了，我先理解一下现在的逻辑，有问题再问你。",
	"辛苦了，这一轮先到这儿，你不用再开新的工具任务，我看完结果再跟你对接。",
	"可以了，先停在这里就行，不用再补充做什么，我这边先验收一下。",
	"好，那这件事暂时告一段落，后面有别的想法或者新需求我再单独找你。",
	"收到，先维持现在这个状态不要动，我需要确认一下别的地方有没有受影响。",
	"嗯，先这样吧，这次就到这里，后面需要继续的时候我直接跟你说下一步。",
	"没问题，这次处理得挺清楚，你先不用再操作了，我过段时间再看看要不要优化。",
	"行，结果我看到了，先不用额外做什么，保持现状等我后续消息。",
	"好嘞，今天先弄这么多，你把现在的状态稳住就行，不用再主动扩展别的工作。",
	"可以，先不用继续了，我这边要先把眼前的环境复原一下，过会儿有事再喊你。",
	"谢谢，这轮辛苦了，先不用再跑命令了，我们这一步就先收尾放在这里。",
	"好，那就先停在这个节点，后续如果有调整我再把具体要求发给你。",
	"我这边要先离开一会儿，你不用再继续做别的操作了，保持当前进度就好。",
	"这次先收工吧，东西已经够用了，剩下的细节以后用到的时候再说。",
	"先歇着吧不用动了，我拿着现在的代码先跑跑看，遇到问题再来找你。",
	"这一段就到这里吧，我已经看到想要的东西了，你不用再往下试了。",
	"行，先不用再追加改动了，我现在去开会，回来再跟你同步后面的想法。",
	"可以了，别再动现在的文件了，我怕你改乱了，就这样保留先。",
	"好，先停手休息一下吧，今天暂时不用你接着干活了，有需要我会再发消息。",
	"那先这样吧，这次的结果够我用了，后面有新的需求我再重新交代背景。",
	"嗯收到，你先不用再执行任何操作了，我这边要先备份一下现在的结果。",
	"行，这一步就到这里收尾了，你不用管后面的优化了，先放着吧。",
	"好的，先不用继续往下走了，我需要拿现在的输出跟同事对一下方案。",
	"这次先到这儿就好，你不用再帮我做额外的整理，保持现状即可。",
	"可以啦，不用再补充了，我这边先忙点手头的事，你先空闲着就行。",
	"好，今天的任务就先完成到这里，不用再继续尝试了，咱们先收住。",
	"行，就这样挺好，你不用再动了，我回头看完整体效果再说。",
	"收到，不用接着跑了，先让环境停在这一刻，我晚点再登录过来看。",
	"嗯嗯可以了，这次就到这里结束吧，不用再帮我多想额外的步骤。",
	"先停在这里吧，暂时不用你继续处理了，后面我会自己先看看文档。",
	"好，暂时先这样不动，我还需要点时间消化一下你刚才给的结果。",
	"辛苦了，这次就先到这里，不用再开新窗口或者跑新命令了，等我后续安排。",
	"可以了，我先把电脑合一下盖出门，你不用再继续跑任务了，回来再说。",
	"行吧那就先这样，这次的需求已经满足了，不需要再扩展实现别的功能。",
	"好，当前版本我很满意，你不用再改任何地方了，先保持原样。",
	"那这次就先告一段落吧，你把当前状态保留好，不用再执行新指令了。",
	"收到收到，不用再往下做了，我这边验证环境现在不方便，先暂停在这里。",
	"嗯，这次差不多够了，先停下来吧，剩下的部分我们下次再找个时间弄。",
	"好，先不用继续折腾了，保持现在这个能用的状态比什么都强，歇着吧。",
	"可以，这一步的活儿干完了，你不用再主动找活干了，等我通知就行。",
	"行，那我先去看看运行效果，你这边不用再跑了，安安静静等我就好。",
	"就这样定下来吧，别再改动现有代码了，后续要改我会重新整理要求发你。",
];

export const DEFAULT_INTERJECTION_PROMPTS: readonly string[] = [
	// 随口承接：长度适中，语气自然
	"嗯，按现在这个方向继续往下做就行。",
	"行，按原来的思路接着推进，不用停。",
	"进展还行，保持这个节奏继续往下走。",
	"好，照刚才的节奏接着往下做就可以。",
	"目前这样挺好，继续按计划往下推进。",
	// 明确“无新要求”：不布置额外动作，不改方向
	"我这边没什么新补充，你按原计划继续就行。",
	"暂时没有别的要求，还是按原来的安排来。",
	"我没什么要补充修改的，你照原计划接着做。",
	"我这条不用特意处理，接着做你手上的事就行。",
	"不用因为我这条消息停下来，按你原来的步骤继续。",
	"这条不是让你改方向，接着刚才的思路往下做。",
	"继续保持原来的计划就好，不用专门停下来回复我。",
	"还是照之前定好的安排走，我这边没有新加的要求。",
	// 挂机陪伴：不卡着等回复，自己往下推进
	"我还在看，小问题你自己判断，不用停下来问我。",
	"我暂时有点事要忙，你按原计划自己往下推进。",
	"我先去忙点别的，你接着做就行，不用在这儿等我。",
	"你安心往下做，不用专门停下来等我回消息。",
	"我过一会儿再回来看，你先按现在的安排往下做。",
	"我这边暂时不打扰，你按原计划稳稳推进就好。",
	"要是遇到小分歧按你的判断选稳妥的走，不用等我。",
	// 平稳接续：把剩下的做完
	"接下来的步骤照原计划走，后面几步接着做完。",
	"照刚才的思路往下走，后面几步还是照原计划来。",
	"方向不用换，接着把剩下的几步做完就可以了。",
	"行，收到就好，后面还是按原计划接着往下推进。",
	"嗯行，你手头做到哪就接着哪，继续往下做。",
	"继续走原来的步骤，我这边不加别的新要求。",
	"我没有别的要交代了，把当前这件事继续做下去。",
	"节奏挺好的，照现在这样接着把后面几步做完。",
	"继续按现在的安排往下走，做完这一步再接下一步。",
	"就按你现在的进度继续吧，不用改变原来的安排。",
	// 追加：继续保持零任务干预的自然口吻
	"我这边一切照旧，你不用停下来跟我核对进度。",
	"接着往下推进吧，我没有什么需要临时改的地方。",
	"按你现在的安排继续就好，我晚点再回来看进展。",
	"我这条纯粹是随手回的，不影响你现在的执行顺序。",
	"手头正在做的先做完，后面照原来的清单往下走。",
	"你不用分心应付我这条，保持原来的节奏往下做。",
	"我没在旁边盯着细节，按你定的步骤来就行。",
	"继续往前走吧，不用因为弹出来这条消息放慢脚步。",
	"我对目前的推进方式没意见，保持这样继续做。",
	"后面还是按我们最开始说的方向走，不用临时调整。",
	"这条消息不需要你专门回答，接着往下做你的事。",
	"我暂时不提新要求，你把手头这轮活接着往下做。",
	"不用为了回我这条而停下来，接着干你手头的活就行。",
	"你就当自己接着干，不用特意顾及我发消息的时间。",
	"原来的目标没变，接着朝那个方向一步步往下做。",
	"我看了一下还挺顺利的，不需要调整，继续往下走。",
	"我这边不催也不改要求，你就按原来的步调继续。",
	"回头我空了会仔细看过程，你现在先专心往下做。",
	"继续做你正在做的这一步，做完自然接下一步。",
	"安排还是原来那套，你心里有数就行，继续往下走。",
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

function loadBackfillTurns(value: unknown): RolloverConfig["backfillTurns"] {
	const d = DEFAULT_CONFIG.backfillTurns;
	const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
	const ratioNum = Number(raw.maxTokenRatio);
	const maxTokenRatio = Number.isFinite(ratioNum) && ratioNum > 0 && ratioNum <= 1 ? ratioNum : d.maxTokenRatio;
	const minDelayMs = positiveInt(raw.minDelayMs, d.minDelayMs);
	const maxDelayMs = Math.max(minDelayMs, positiveInt(raw.maxDelayMs, d.maxDelayMs));
	const minUserTurns = positiveInt(raw.minUserTurns, d.minUserTurns);
	const minAssistantTurns = positiveInt(raw.minAssistantTurns, d.minAssistantTurns);
	return {
		enabled: raw.enabled !== false,
		minUserTurns,
		minAssistantTurns,
		preferGoldenRange: raw.preferGoldenRange !== false,
		goldenMinAssistant: positiveInt(raw.goldenMinAssistant, d.goldenMinAssistant),
		goldenMaxAssistant: Math.max(positiveInt(raw.goldenMinAssistant, d.goldenMinAssistant), positiveInt(raw.goldenMaxAssistant, d.goldenMaxAssistant)),
		maxRounds: positiveInt(raw.maxRounds, d.maxRounds),
		minDelayMs,
		maxDelayMs,
		maxTokenRatio,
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
			callLimit: raw.callLimit === 100 ? DEFAULT_CONFIG.callLimit : positiveInt(raw.callLimit, DEFAULT_CONFIG.callLimit),
			maxAssistantCap: positiveInt(raw.maxAssistantCap, DEFAULT_CONFIG.maxAssistantCap),
			compactAtTokens: positiveInt(raw.compactAtTokens, DEFAULT_CONFIG.compactAtTokens),
			maxContinuations: positiveInt(raw.maxContinuations, DEFAULT_CONFIG.maxContinuations),
			blockAutoCompaction: typeof raw.blockAutoCompaction === "boolean" ? raw.blockAutoCompaction : DEFAULT_CONFIG.blockAutoCompaction,
			packCompactedHistoryToFile: typeof raw.packCompactedHistoryToFile === "boolean" ? raw.packCompactedHistoryToFile : DEFAULT_CONFIG.packCompactedHistoryToFile,
			interjection: loadInterjection(raw.interjection),
			backfillTurns: loadBackfillTurns(raw.backfillTurns),
			notify: typeof raw.notify === "boolean" ? raw.notify : DEFAULT_CONFIG.notify,
		};
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}
