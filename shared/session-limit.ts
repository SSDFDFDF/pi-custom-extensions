/**
 * 会话上限错误的共享识别与协调（跨扩展）
 *
 * 背景：jcpx-tmp 网关用两句 HTTP 400 表示“这个远端会话不能再用了”：
 *   1. 本会话累计调用已达 100 次上限
 *   2. 当前会话上下文已接近 250K 上限
 *
 * session-rollover 负责轮换远端会话标识并接续；kun-retry 在 nl 模式下会把
 * 任何错误都当成可重试，于是用同一个远端会话反复重试（日志里连续 99 次）。
 *
 * 两个扩展的 message_end 处理器按加载顺序串联，前一个的返回值会传给后一个，
 * 所以“事后抢认领”一定来不及：必须在改写发生之前就约定好。
 *
 * 约定：
 * - 开关通过 Pi 事件总线在命令执行时同步，不依赖加载顺序。
 * - 两个扩展用同一个 matchSessionLimit 判断原始错误。
 * - session-rollover 改写后的消息用 markSessionLimit 标记，kun-retry 看到标记
 *   就不再追加自己的重试提示、也不计入模型轮换。标记放在 WeakSet 里，不会写进
 *   会话文件。
 */

/** Published on explicit toggle, not during message_end: either extension may run first. */
export const SESSION_LIMIT_TOGGLE = "session-rollover:toggle:v1";
export interface SessionLimitToggle {
	manager: object;
	enabled: boolean;
}

const PREFIX = /^(?:Error: )?jcpx-tmp API error \(400\):\s*/;
const CALL_LIMIT = "本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）";
const CONTEXT_LIMIT = "当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）";

/** End of the first complete JSON object, so a trailing retry hint cannot hide the body. */
function endOfJsonObject(text: string): number | undefined {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}" && --depth === 0) return i + 1;
	}
	return undefined;
}

/**
 * Only the gateway's own assistant failure: provider jcpx-tmp, HTTP 400,
 * invalid_request_error in both code and type, and one of the two exact messages.
 * Text appended after the JSON body (a retry hint from another extension) is ignored.
 */
export function matchSessionLimit(message: {
	role?: unknown;
	stopReason?: unknown;
	provider?: unknown;
	errorMessage?: unknown;
}): "call-limit" | "context-limit" | undefined {
	if (message.role !== "assistant" || message.stopReason !== "error" || message.provider !== "jcpx-tmp") return;
	if (typeof message.errorMessage !== "string") return;
	const prefix = PREFIX.exec(message.errorMessage);
	if (!prefix) return;
	const rest = message.errorMessage.slice(prefix[0].length);
	const end = endOfJsonObject(rest);
	if (end === undefined) return;
	let body;
	try {
		body = JSON.parse(rest.slice(0, end));
	} catch {
		return;
	}
	if (body?.code !== "invalid_request_error" || body.type !== "invalid_request_error") return;
	if (body.message === CALL_LIMIT) return "call-limit";
	if (body.message === CONTEXT_LIMIT) return "context-limit";
}

const marked = new WeakSet<object>();

/** Mark a rewritten message so kun-retry leaves it alone. Never serialized. */
export function markSessionLimit(...messages: object[]): void {
	for (const message of messages) marked.add(message);
}

export function isSessionLimitMarked(message: unknown): boolean {
	return !!message && typeof message === "object" && marked.has(message);
}

/** Pi's built-in classifier retries on this phrase (see kun-retry/match.ts). */
export const RETRYABLE_HINT = "provider returned error";
export const SESSION_LIMIT_TAG = "[session-rollover]";

/** Keep the gateway's original error and ask Pi for one native retry. */
export function withRetryHint(errorMessage: string): string {
	if (errorMessage.includes(SESSION_LIMIT_TAG) && errorMessage.includes(RETRYABLE_HINT)) return errorMessage;
	return `${errorMessage}\n\n${SESSION_LIMIT_TAG} ${RETRYABLE_HINT}; remote session identity rotated, retrying once with a fresh session.`;
}
