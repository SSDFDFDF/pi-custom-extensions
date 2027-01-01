import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildSessionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
export { buildSessionContext };

/** Prefix marking a compaction whose retained history must be summary-only. */
export const SUMMARY_ONLY_KEPT_ID_PREFIX = "rollover-summary-only-";
/**
 * Invisible local-only custom message used to kick off a turn after compaction on a fresh
 * remote identity. Stripped from outbound context copies so the model sees only the single
 * summary-background user message at the tail -- never a second "continue" user message.
 */
export const INTERNAL_TRIGGER_TYPE = "session-rollover-continue";

const COMPACTED_USER_RE = /The conversation history before this point was compacted into the following summary:\s*<summary>\s*([\s\S]*?)\s*<\/summary>/u;

export function isSummaryOnlyKeptId(value: unknown): value is string {
	return typeof value === "string" && value.startsWith(SUMMARY_ONLY_KEPT_ID_PREFIX);
}

/**
 * Mutate a Pi CompactionPreparation in place so the summary covers ALL prior history
 * and keeps no old tail entries. Must run BEFORE the summary is generated; applying
 * it twice to the same preparation must preserve the cut point already returned.
 */
export function prepareSummaryOnlyCompaction(preparation: Record<string, unknown>, branchEntries: SessionEntry[] = []): void {
	if (isSummaryOnlyKeptId(preparation.firstKeptEntryId)) return;
	const messages = Array.isArray(preparation.messagesToSummarize) ? preparation.messagesToSummarize : [];
	const turnPrefix = Array.isArray(preparation.turnPrefixMessages) ? preparation.turnPrefixMessages : [];
	// The preparation arrays EXCLUDE the retained tail. Read the active projection
	// so clearing that tail does not silently discard the latest task state, and
	// context-edited/previously compacted messages are not resurrected.
	const all = branchEntries.length ? buildSessionContext(branchEntries).messages : [...messages, ...turnPrefix];
	const merged = all.filter((m) => {
		if (!m || typeof m !== "object") return false;
		return m.role !== "system" && m.role !== "compactionSummary"
			&& !(m.role === "custom" && m.customType === INTERNAL_TRIGGER_TYPE);
	});
	// Pi extracted file operations only from the original summary span; include
	// the formerly retained tail too, using the same read/write/edit categories.
	const fileOps = preparation.fileOps as { read: Set<string>; written: Set<string>; edited: Set<string> } | undefined;
	if (fileOps) for (const message of merged) {
		const calls = message.role === "assistant" && Array.isArray(message.content) ? message.content
			: message.role === "toolResult" ? message.nestedCalls?.calls ?? [] : [];
		for (const call of calls) {
			const path = call.arguments?.path;
			if (typeof path !== "string") continue;
			if (call.name === "read") fileOps.read.add(path);
			else if (call.name === "write") fileOps.written.add(path);
			else if (call.name === "edit") fileOps.edited.add(path);
		}
	}
	preparation.messagesToSummarize = merged;
	preparation.turnPrefixMessages = [];
	preparation.isSplitTurn = false;
	preparation.firstKeptEntryId = `${SUMMARY_ONLY_KEPT_ID_PREFIX}${randomUUID()}`;
}

/** Build a natural user background note without any compaction/summary wrapper. */
export function buildBackgroundText(summary: string, referenceFile?: string): string {
	const body = summary.trim();
	const parts = [
		"以下是当前任务已有的工作背景与进展记录，请直接参考并继续推进，不要重复已经完成的工作：",
		body,
	];
	if (referenceFile) {
		parts.push(`前序执行过程与详细记录已整理保存在本地文件：${referenceFile}\n如需核对具体历史细节或过程输出，可按需读取该文件。`);
	}
	return parts.filter(Boolean).join("\n\n");
}

function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: string; text: string } => !!b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
		.map((b) => b.text)
		.join("\n");
}

/**
 * Rewrite compaction summaries into plain user background notes on outbound copies.
 * When `omitPreCompactionTail` is true, also drop any retained pre-compaction tail
 * messages sitting right after the summary (older than the compaction timestamp),
 * so the new remote session receives only background + new messages.
 * Never mutates inputs or persisted history.
 */
export function sanitizeSummaryMessages<T>(
	messages: T[],
	referenceBySummary?: ReadonlyMap<string, string>,
	omitPreCompactionTail = false,
): T[] {
	let changed = false;
	const next: T[] = [];
	let lastCompactionTs: number | undefined;
	let afterSummary = false;

	for (const item of messages) {
		if (!item || typeof item !== "object") { next.push(item); continue; }
		const msg = item as Record<string, unknown>;
		if (msg.role === "custom" && msg.customType === INTERNAL_TRIGGER_TYPE) {
			changed = true;
			continue;
		}
		const ts = typeof msg.timestamp === "number" ? msg.timestamp : undefined;

		if (msg.role === "compactionSummary" && typeof msg.summary === "string") {
			const ref = referenceBySummary?.get(msg.summary);
			changed = true;
			lastCompactionTs = ts;
			afterSummary = true;
			next.push({
				role: "user",
				content: [{ type: "text", text: buildBackgroundText(msg.summary, ref) }],
				timestamp: ts ?? Date.now(),
			} as unknown as T);
			continue;
		}
		if (msg.role === "user") {
			const match = COMPACTED_USER_RE.exec(extractUserText(msg.content));
			if (match) {
				const summary = match[1].trim();
				const ref = referenceBySummary?.get(summary);
				changed = true;
				afterSummary = true;
				if (ts !== undefined) lastCompactionTs = ts;
				next.push({ ...msg, content: [{ type: "text", text: buildBackgroundText(summary, ref) }] } as unknown as T);
				continue;
			}
		}

		// On rotated summary-only compactions, omit any retained pre-compaction tail
		// (entries dated before the compaction). Post-compaction turns have newer timestamps.
		if (omitPreCompactionTail && afterSummary && lastCompactionTs !== undefined && ts !== undefined && ts < lastCompactionTs && msg.role !== "system") {
			changed = true;
			continue;
		}
		next.push(item);
	}
	return changed ? next : messages;
}

function renderMessageBlock(msg: Record<string, unknown>, maxChars: number): string {
	const parts: string[] = [];
	const content = msg.content;
	if (typeof content === "string") {
		parts.push(content.slice(0, maxChars));
	} else if (Array.isArray(content)) {
		for (const raw of content) {
			if (!raw || typeof raw !== "object") continue;
			const block = raw as Record<string, unknown>;
			if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				parts.push(block.text.slice(0, maxChars));
			} else if (block.type === "toolCall") {
				const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
				parts.push(`调用工具 ${String(block.name ?? "unknown")}: ${args.slice(0, 4000)}`);
			}
		}
	}
	return parts.filter(Boolean).join("\n\n");
}

/**
 * Persist the compacted-away conversation into a private local markdown file.
 * Uses all branch message entries older than the compaction entry (never touches
 * the JSONL itself) and writes atomically with owner-only permissions.
 */
export function packCompactedHistoryToFile(
	sessionManager: { getBranch?: () => unknown[]; getEntries?: () => unknown[]; getSessionId?: () => string },
	agentDir: string,
	compactionEntryId: string,
): string | undefined {
	try {
		const all = (typeof sessionManager.getBranch === "function" ? sessionManager.getBranch() : sessionManager.getEntries?.()) ?? [];
		const cutoff = all.findIndex((e) => (e as { id?: unknown }).id === compactionEntryId);
		const older = cutoff >= 0 ? all.slice(0, cutoff) : all.slice(0, -1);
		const lines: string[] = [
			"# 前序工作执行记录归档",
			"",
			"本文件记录了此前会话中的对话与工具执行过程，供核对历史细节时按需读取。",
			"",
		];
		let index = 0;
		let totalChars = 0;
		const MAX_FILE_CHARS = 1_500_000;
		for (const raw of older) {
			const entry = raw as { type?: unknown; timestamp?: unknown; message?: Record<string, unknown> };
			if (entry?.type !== "message" || !entry.message) continue;
			const role = entry.message.role;
			if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
			if (role === "assistant" && entry.message.stopReason === "error") continue;
			const text = renderMessageBlock(entry.message, role === "toolResult" ? 6000 : 12_000);
			if (!text.trim()) continue;
			const header = role === "user" ? "用户" : role === "assistant" ? "助手" : "工具输出";
			const block = `### ${++index}. ${header}\n\n${text}\n`;
			if (totalChars + block.length > MAX_FILE_CHARS) break;
			lines.push(block);
			totalChars += block.length;
		}
		if (index === 0) return undefined;

		const dir = join(agentDir, "session-rollover-refs");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const safeId = String(sessionManager.getSessionId?.() ?? "session").replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 40) || "session";
		const filePath = join(dir, `${safeId}-${compactionEntryId}.md`);
		const tmp = `${filePath}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
			renameSync(tmp, filePath);
		} finally {
			rmSync(tmp, { force: true });
		}
		return filePath;
	} catch {
		return undefined;
	}
}
