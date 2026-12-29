/**
 * 会话上限错误的共享识别与协调（跨扩展）
 *
 * 背景：网关用以下 HTTP 400 表示会话上限（不限端点、不限 provider）：
 *   1. 本会话累计调用已达 100 次上限
 *   2. 当前会话上下文已接近 250K 上限
 *   3. 当前会话已达 100 轮上限
 *   4. 对应的英文文案（如 This session has reached its limit of 100 API calls...）
 *
 * session-rollover 负责处理上限；kun-retry 在 nl 模式下会把
 * 任何错误都当成可重试，于是用同一个远端会话反复重试（日志里连续 99 次）。
 *
 * 两个扩展的 message_end 处理器按加载顺序串联，前一个的返回值会传给后一个，
 * 所以“事后抢认领”一定来不及：必须在改写发生之前就约定好。
 *
 * 约定：
 * - 开关通过 Pi 事件总线在会话启动、轮次开始或命令执行时同步，不依赖加载顺序。
 * - 两个扩展用同一个 matchSessionLimit 判断原始错误。
 * - session-rollover 改写后的消息用 markSessionLimit 标记，kun-retry 看到标记
 *   就不再追加自己的重试提示、也不计入模型轮换。标记放在 WeakSet 里，不会写进
 *   会话文件。
 */

/** Publish mode changes before message_end: either extension may run first. */
export const SESSION_LIMIT_TOGGLE = "session-rollover:toggle:v1";
export interface SessionLimitToggle {
	manager: object;
	enabled: boolean;
	/** Local retry handling does not imply global identity isolation. */
	globalEnabled: boolean;
}

const INVALID_REQUEST = "invalid_request_error";

/** Recognized session-limit classes, plus gateway credential blocks and session stops. */
export type SessionLimitKind = "call-limit" | "context-limit" | "round-limit" | "manual-limit" | "credential-block" | "session-stopped";

// Match the whole limit clause and the instruction, not numbers in arbitrary provider text.
const TRAILING_NOTE = /[。.!！]?(?:（[^（）]*）|\([^()]*\))[。.!！]?$/u;
const NEW_SESSION = /^(.{1,40}上限)[，,。.;；:：!！]?请(?:直接)?(?:新开(?:一个)?会话|(?:开启|创建|打开)(?:一个)?新会话)(?:继续(?:对话)?)?[。.!！]?$/u;
const ROUND_LIMIT = /^(?:当前|本|该)会话(?:累计)?(?:已达到?|已超过)100轮的?上限$/u;
const CALL_LIMIT_PATTERN = /^(?:当前|本|该)会话(?:累计)?调用(?:次数)?(?:已达到?|已超过)100次的?上限$/u;
const CONTEXT_LIMIT_PATTERN = /^(?:当前|本|该)会话的?上下文(?:已?接近|已达到?|已超过)250k(?:tokens?)?的?上限$/iu;

// English counterparts of the same three gateway limits. Whole-clause anchored:
// session subject + affirmative limit verb + exact 100 calls / 100 rounds / 250K,
// followed by an explicit instruction to start a new session (never retry later).
const EN_SUBJECT = String.raw`(?:(?:this|the)\s+(?:current\s+)?|current\s+)session`;
const EN_VERB = String.raw`(?:has\s+(?:already\s+|now\s+)?)?(?:reached|exceeded|hit)`;
const EN_APPROACH = String.raw`(?:is\s+(?:now\s+)?(?:approaching|near|close\s+to)|${EN_VERB})`;
const EN_NEW_SESSION = String.raw`(?:please\s+|directly\s+)*(?:start|open|create)\s+(?:a\s+)?new\s+session(?:\s+to\s+continue(?:\s+(?:the\s+)?(?:task|conversation|work))?)?`;
const EN_REASSURANCE = String.raw`(?:previously\s+approved\s+records\s+are\s+unaffected|previous(?:ly)?\s+(?:approved\s+)?(?:records|rounds?|messages?|history)\s+(?:are\s+)?(?:unaffected|preserved|retained)|completed\s+turns?\s+(?:will\s+still\s+count|still\s+count)(?:\s+toward\s+your\s+pass\s+rate)?)`;
const EN_ROUND_LIMIT = new RegExp(String.raw`^${EN_SUBJECT}\s+${EN_VERB}\s+(?:its\s+|the\s+)?(?:limit\s+of\s+)?100[\s-]*(?:rounds?|turns?)(?:\s+(?:limit|cap))?$`, "i");
const EN_CALL_PATTERN = new RegExp(String.raw`^${EN_SUBJECT}\s+${EN_VERB}\s+(?:its\s+|the\s+)?(?:limit\s+of\s+)?100[\s-]*(?:api[\s-]+)?calls?(?:\s+(?:limit|cap))?$`, "i");
const EN_CONTEXT_PATTERN = new RegExp(String.raw`^${EN_SUBJECT}(?:'s)?\s+(?:context(?:\s+window)?\s+)?${EN_APPROACH}\s+(?:its\s+|the\s+)?(?:context\s+)?(?:limit\s+of\s+)?250\s*k(?:\s*tokens?)?(?:\s+context)?(?:\s+(?:limit|cap))?$`, "i");

// Every recognized limit is handled by session-rollover. Only the exact call-limit message
// keeps a compaction threshold; all other matches must compact before continuing.
const CALL_LIMIT = "本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）";
const CONTEXT_LIMIT = "当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）";
const EN_CALL_LIMIT_MESSAGE = "This session has reached its limit of 100 API calls. Start a new session to continue. Previously approved records are unaffected.";

// Any non-retry reassurance tail is allowed after "Start a new session to continue",
// because gateways vary this sentence ("Completed turns are unaffected.", "Your
// account is unaffected.", "Completed turns will still count..."). Tails offering a
// retry branch (retry / try again / 稍后重试) are still rejected.
const EN_TAIL_FORBIDDEN = /\bretry\b|\btry\s+again\b|\bwait\b|稍后|重试/iu;

function matchEnglishLimit(text: string): SessionLimitKind | undefined {
	const raw = text.trim().replace(/\s+/gu, " ");
	const instruction = new RegExp(String.raw`^(.+?)[.,;:!]?\s+(${EN_NEW_SESSION})(?=$|[\s.,;:!])\s*[.,;:!]?\s*(.*)$`, "iu").exec(raw);
	if (!instruction) return;
	const reason = instruction[1];
	const tail = (instruction[3] ?? "").trim().replace(/[。！!]+$/u, "");
	if (tail.length > 240 || EN_TAIL_FORBIDDEN.test(tail)) return;
	if (EN_ROUND_LIMIT.test(reason)) return "round-limit";
	if (EN_CALL_PATTERN.test(reason)) return text.trim() === EN_CALL_LIMIT_MESSAGE ? "call-limit" : "manual-limit";
	if (EN_CONTEXT_PATTERN.test(reason)) return "context-limit";
}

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
 * True when the object starting at `from` is an element of a JSON array rather
 * than a body in its own right. The scan below finds braces anywhere, so without
 * this guard `[{...}]` would match on the inner object and treat an array-wrapped
 * payload as a gateway limit.
 */
function isArrayElement(text: string, from: number): boolean {
	for (let i = from - 1; i >= 0; i--) {
		const ch = text[i];
		if (/\s/u.test(ch)) continue;
		return ch === "[" || ch === ",";
	}
	return false;
}

/**
 * Allow transport labels and simple placeholders such as {retry}. Once a
 * candidate body starts, never reinterpret its children as top-level errors,
 * even if the outer object is truncated or otherwise invalid.
 */
function extractErrorBody(text: string): unknown {
	let from = text.indexOf("{");
	for (let attempts = 0; from !== -1 && attempts < 8; attempts++) {
		if (isArrayElement(text, from)) return;
		const end = endOfJsonObject(text.slice(from));
		if (end === undefined) return;
		const candidate = text.slice(from, from + end);
		if (/^\{[\w.-]+\}$/u.test(candidate)) {
			from = text.indexOf("{", from + end);
			continue;
		}
		try {
			return JSON.parse(candidate);
		} catch {
			return;
		}
	}
}

/**
 * The human message of an invalid-request failure, read from either body shape:
 * the flat one this gateway emits (`{code, type, message}`) or the standard
 * nested one used by OpenAI- and Anthropic-compatible endpoints
 * (`{error: {type, message}}`).
 *
 * Both markers are required on the flat shape. A nested envelope may legitimately
 * carry `code: null`, but any other explicit code is a different failure class and
 * must not rotate an identity.
 */
function readInvalidRequestMessage(body: unknown): string | undefined {
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const flat = body as Record<string, unknown>;
	if (flat.code === INVALID_REQUEST && flat.type === INVALID_REQUEST && typeof flat.message === "string") {
		return flat.message;
	}
	const nested = flat.error;
	if (nested && typeof nested === "object" && !Array.isArray(nested)) {
		const inner = nested as Record<string, unknown>;
		if (inner.type !== INVALID_REQUEST || typeof inner.message !== "string") return undefined;
		if (inner.code != null && inner.code !== INVALID_REQUEST) return undefined;
		return inner.message;
	}
	return undefined;
}

// Credential redaction rules applied to outbound model context after a gateway block.
// Only the secret value itself is replaced with [REDACTED]; surrounding syntax,
// tool names and identifiers stay intact so the model can locate and fix the file.
const ASSIGNMENT_RE = /\b(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|password|passwd|private[_-]?key)\b\s*[:=]\s*(?:"([^"\n]{6,})"|'([^'\n]{6,})'|((?=.*\d)[A-Za-z0-9_+/.=-]{16,}))/giu;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/giu;
const LITERAL_RULES = [
	// PEM private keys (including multi-line bodies).
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
	// Provider key prefixes: sk-..., ghp_/gho_/ghu_/ghs_/ghr_, github_pat_, AKIA..., xoxb-...
	/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu,
	// JWTs (three base64url segments).
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/gu,
];

function isPlaceholderValue(value: string): boolean {
	return /\[REDACTED\]/iu.test(value) || /^(?:redacted|<[^>]+>|x+|-+)$/iu.test(value) || /^\$?[A-Z_][A-Z0-9_.]*$/u.test(value);
}

/** Replace credential-like literals in a string with [REDACTED]. Idempotent. */
export function redactCredentials(input: string): { text: string; redactions: number } {
	let text = input;
	let redactions = 0;
	text = text.replace(ASSIGNMENT_RE, (match, dq: string | undefined, sq: string | undefined) => {
		const value = dq ?? sq ?? "";
		if (isPlaceholderValue(value)) return match;
		redactions++;
		if (dq !== undefined) return match.replace(`"${dq}"`, '"[REDACTED]"');
		if (sq !== undefined) return match.replace(`'${sq}'`, "'[REDACTED]'");
		const sep = match.indexOf("=");
		const colon = match.indexOf(":");
		const cut = sep !== -1 ? sep : colon;
		return `${match.slice(0, cut + 1)}[REDACTED]`;
	});
	for (const re of LITERAL_RULES) {
		text = text.replace(re, () => {
			redactions++;
			return "[REDACTED]";
		});
	}
	text = text.replace(BEARER_RE, (_match, scheme: string) => {
		redactions++;
		return `${scheme} [REDACTED]`;
	});
	return { text, redactions };
}

function redactValue(value: unknown): { value: unknown; changed: boolean } {
	if (typeof value === "string") {
		const r = redactCredentials(value);
		return { value: r.text, changed: r.redactions > 0 };
	}
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((item) => {
			const r = redactValue(item);
			if (r.changed) changed = true;
			return r.value;
		});
		return { value: changed ? next : value, changed };
	}
	if (value && typeof value === "object") {
		let changed = false;
		const next: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const r = redactValue(item);
			next[key] = r.value;
			if (r.changed) changed = true;
		}
		return { value: changed ? next : value, changed };
	}
	return { value, changed: false };
}

/** Redact credential-like literals in outbound context messages without mutating inputs. */
export function redactContextMessages<T>(messages: T[]): T[] {
	let changed = false;
	const next = messages.map((m) => {
		if (!m || typeof m !== "object") return m;
		const msg = m as Record<string, unknown>;
		// Never rewrite the system prompt (it may intentionally contain docs about keys).
		if (msg.role === "system") return m;
		const r = redactValue(msg.content);
		// Tool call arguments are strings/JSON too.
		const args = msg.arguments ? redactValue(msg.arguments) : { value: undefined, changed: false };
		if (!r.changed && !args.changed) return m;
		changed = true;
		const out: Record<string, unknown> = { ...msg, content: r.value };
		if (args.changed) out.arguments = args.value;
		return out as T;
	});
	return changed ? next : messages;
}

// Gateway pre-forward credential blocks: reject unambiguous non-key errors
// (auth service overload, bad provider API key, deleted group) by requiring
// explicit credential-content wording plus redact-or-new-session instruction.
const CREDENTIAL_SUBJECT = String.raw`(?:real\s+)?(?:api[\s-]+key|private[\s-]+key|credential|credentials|secret|token|密钥|私钥|凭据)`;

function isCredentialBlock(text: string): boolean {
	const normalized = text.trim().replace(/\s+/gu, " ");
	// Chinese gateway wordings observed in history and variants.
	const zhRedactOrNew = /(?:移除|删除|脱敏|清理)[^。.;；]{0,12}(?:重试|或|后)?[^。.;；]{0,12}(?:新开会话|新开一个会话|新建会话)|请(?:清理|脱敏)[^。.;；]{0,12}后?新开会话/u;
	if (zhRedactOrNew.test(normalized) && /(?:疑似)?真实(?:的)?(?:密钥|私钥|凭据)|疑似真实密钥|真实密钥\/私钥\/凭据|敏感违规内容/u.test(normalized)
		&& /(?:拦截|中止|阻断|包含|检测)/u.test(normalized)) {
		return true;
	}
	// English wording: must mention a credential class AND either redaction + retry
	// or an explicit new-session instruction.
	const hasCred = new RegExp(String.raw`(?:real\s+)?${CREDENTIAL_SUBJECT}|private key`, "iu").test(normalized);
	if (!hasCred || !/blocked|intercepted|redact|credential|suspected/iu.test(normalized)) return false;
	const redactInstruction = /\b(?:remove|redact|delete|clean|sanitize)\b[^.;]*\b(?:try again|retry|or|and)\b/iu.test(normalized);
	const newSession = /\b(?:or\s+|and\s+|please\s+)?(?:start|open|create)\s+(?:a\s+)?new\s+session\b/iu.test(normalized);
	const mentionsBlock = /\bblock(?:ed|s)?\b|intercepted|\bsuspected\s+(?:real\s+)?(?:api|private)\s+key/iu.test(normalized);
	return mentionsBlock && hasCred && (redactInstruction || newSession);
}

/**
 * A recognized session limit from any provider or endpoint: an assistant failure
 * whose body is an `invalid_request_error` carrying one of the gateway limit
 * clauses plus an instruction to open a new session. The provider name, the
 * endpoint and the HTTP status are never inspected.
 *
 * Text appended after the JSON body (a retry hint from another extension) is
 * ignored, and a body-less message never matches: the markers plus the exact
 * limit clause are what keep an arbitrary error from rotating an identity.
 */
// Gateway session-level shutdown: stronger than a single-request credential
// block, instructs starting a new session (the remote session id itself is stopped).
function isSessionStopped(text: string): boolean {
	const s = text.trim().replace(/\s+/gu, " ");
	const re = new RegExp(
		String.raw`^${EN_SUBJECT}\s+was\s+(?:stopped|terminated|closed|halted)\s+because\s+(?:it\s+)?may\s+contain\s+(?:a\s+)?(?:key|token|api[\s-]+key|credential|sign-in\s+credential)[^.]{0,60}\.\s*(?:please\s+)?(?:remove|redact)\b[^.]{0,60}\bstart\s+(?:a\s+)?new\s+session\.?(?:\s+your\s+account\s+is\s+unaffected\.)?$`,
		"iu",
	);
	return re.test(s);
}

export function matchSessionLimit(message: {
	role?: unknown;
	stopReason?: unknown;
	provider?: unknown;
	errorMessage?: unknown;
}): SessionLimitKind | undefined {
	if (message.role !== "assistant" || message.stopReason !== "error") return;
	if (typeof message.errorMessage !== "string") return;
	const body = extractErrorBody(message.errorMessage);
	if (body === undefined) return;
	const text = readInvalidRequestMessage(body);
	if (text === undefined) return;
	if (isSessionStopped(text)) return "session-stopped";
	if (isCredentialBlock(text)) return "credential-block";
	const main = text.trim().replace(TRAILING_NOTE, "");
	if (/\d\s+\d/u.test(main)) return; // Never turn "1 00" into "100".
	const reason = NEW_SESSION.exec(main.replace(/\s+/gu, ""))?.[1];
	if (reason) {
		if (ROUND_LIMIT.test(reason)) return "round-limit";
		if (CALL_LIMIT_PATTERN.test(reason)) return text === CALL_LIMIT ? "call-limit" : "manual-limit";
		if (CONTEXT_LIMIT_PATTERN.test(reason)) return text === CONTEXT_LIMIT ? "context-limit" : "manual-limit";
		return;
	}
	return matchEnglishLimit(text);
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

/** Both retry paths use the same hint; a credential block does not rotate the identity. */
export function withRetryHint(errorMessage: string): string {
	if (errorMessage.includes(SESSION_LIMIT_TAG) && errorMessage.includes(RETRYABLE_HINT)) return errorMessage;
	return `${errorMessage}\n\n${SESSION_LIMIT_TAG} ${RETRYABLE_HINT}; native retry requested.`;
}
