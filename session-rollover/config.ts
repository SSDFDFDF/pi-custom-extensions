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
	/** 无法走原生重试时的兜底接续语（优先原生重试，不往历史里插消息）。 */
	continuePrompt: string;
	/** 是否拦截 Pi 在同一会话 ID 下触发的自动压缩，避免助手轮数骤降。 */
	blockAutoCompaction: boolean;
	/** 压缩后将前序详细历史打包为本地参考文件，出站只传摘要与文件路径。 */
	packCompactedHistoryToFile: boolean;
	/** 是否在 UI 上提示每一次轮换。 */
	notify: boolean;
}

export const DEFAULT_CONFIG: Readonly<RolloverConfig> = {
	globalEnabled: false,
	callLimit: 100,
	compactAtTokens: 240_000,
	maxContinuations: 3,
	continuePrompt: "继续",
	blockAutoCompaction: true,
	packCompactedHistoryToFile: true,
	notify: true,
};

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

const LEGACY_DEFAULT_CONTINUE_PROMPT = "提示：此前本会话的全部消息与上下文均完整保留。请从中断处继续当前任务，不要重复已经完成的步骤，也不要重新开头。";

export function loadConfig(path: string): RolloverConfig {
	try {
		const raw = readRawConfig(path);
		return {
			globalEnabled: raw.globalEnabled === true,
			callLimit: positiveInt(raw.callLimit, DEFAULT_CONFIG.callLimit),
			compactAtTokens: positiveInt(raw.compactAtTokens, DEFAULT_CONFIG.compactAtTokens),
			maxContinuations: positiveInt(raw.maxContinuations, DEFAULT_CONFIG.maxContinuations),
			continuePrompt: typeof raw.continuePrompt === "string" && raw.continuePrompt.trim() && raw.continuePrompt.trim() !== LEGACY_DEFAULT_CONTINUE_PROMPT
				? raw.continuePrompt
				: DEFAULT_CONFIG.continuePrompt,
			blockAutoCompaction: typeof raw.blockAutoCompaction === "boolean" ? raw.blockAutoCompaction : DEFAULT_CONFIG.blockAutoCompaction,
			packCompactedHistoryToFile: typeof raw.packCompactedHistoryToFile === "boolean" ? raw.packCompactedHistoryToFile : DEFAULT_CONFIG.packCompactedHistoryToFile,
			notify: typeof raw.notify === "boolean" ? raw.notify : DEFAULT_CONFIG.notify,
		};
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}
