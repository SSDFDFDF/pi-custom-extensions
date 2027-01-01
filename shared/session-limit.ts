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

/** Recognized session limits and content blocks; each has its own recovery policy. */
export type SessionLimitKind = "call-limit" | "context-limit" | "round-limit" | "manual-limit" | "credential-block" | "session-stopped" | "auth-header-block";

// Match the whole limit clause and the instruction, not numbers in arbitrary provider text.
const TRAILING_NOTE = /[。.!！]?(?:（[^（）]*）|\([^()]*\))[。.!！]?$/u;
const NEW_SESSION = /^(.{1,40}上限)[，,。.;；:：!！]?请(?:直接)?(?:新开(?:一个)?会话|(?:开启|创建|打开)(?:一个)?新会话)(?:继续(?:对话)?)?[。.!！]?$/u;
const ROUND_LIMIT = /^(?:当前|本|该)会话(?:累计)?(?:已达到?|已超过)(\d{2,3})轮(?:的)?(?:上限|限制)$/u;
const CALL_LIMIT_PATTERN = /^(?:当前|本|该)会话(?:累计)?调用(?:次数)?(?:已达到?|已超过)(\d{2,3})次的?上限$/u;
const CONTEXT_LIMIT_PATTERN = /^(?:当前|本|该)会话的?上下文(?:已?接近|已达到?|已超过)(\d{2,3})k(?:tokens?)?的?上限$/iu;

// English counterparts of the same three gateway limits. Whole-clause anchored:
// session subject + affirmative limit verb + exact 100 calls / 100 rounds / 250K,
// followed by an explicit instruction to start a new session (never retry later).
const EN_SUBJECT = String.raw`(?:(?:this|the)\s+(?:current\s+)?|current\s+)session`;
const EN_VERB = String.raw`(?:has\s+(?:already\s+|now\s+)?)?(?:reached|exceeded|hit)`;
// Some gateways combine reached and close-to in a single context-limit clause.
const EN_APPROACH = String.raw`(?:is\s+(?:now\s+)?(?:approaching|near|close\s+to)|${EN_VERB}(?:\s+or\s+is\s+close\s+to)?)`;
const EN_NEW_SESSION = String.raw`(?:please\s+|directly\s+)*(?:start|open|create)\s+(?:a\s+)?new\s+session(?:\s+to\s+continue(?:\s+(?:the\s+)?(?:task|conversation|work))?)?`;
const EN_REASSURANCE = String.raw`(?:previously\s+approved\s+records\s+are\s+unaffected|previous(?:ly)?\s+(?:approved\s+)?(?:records|rounds?|messages?|history)\s+(?:are\s+)?(?:unaffected|preserved|retained)|completed\s+turns?\s+(?:will\s+still\s+count|still\s+count)(?:\s+toward\s+your\s+pass\s+rate)?)`;
const EN_ROUND_LIMIT = new RegExp(String.raw`^${EN_SUBJECT}\s+${EN_VERB}\s+(?:its\s+|the\s+)?(?:limit\s+of\s+)?(\d{2,3})[\s-]*(?:(?:assistant|tool(?:[-\s]use)?)[\s-]+)?(?:rounds?|turns?)(?:\s+(?:limit|cap))?$`, "i");
// Explanatory note on tool-use accounting, not an instruction to retry.
const EN_TOOL_TURN_NOTE = /\s+Tool use can add turns\.(?=\s+(?:please\s+|directly\s+)*(?:start|open|create)\b)/iu;
const EN_CALL_PATTERN = new RegExp(String.raw`^${EN_SUBJECT}\s+${EN_VERB}\s+(?:its\s+|the\s+)?(?:limit\s+of\s+)?(\d{2,3})[\s-]*(?:api[\s-]+)?calls?(?:\s+(?:limit|cap))?$`, "i");
const EN_CONTEXT_PATTERN = new RegExp(String.raw`^${EN_SUBJECT}(?:'s)?\s+(?:context(?:\s+window)?\s+)?${EN_APPROACH}\s+(?:its\s+|the\s+)?(?:context\s+)?(?:limit\s+of\s+)?(\d{2,3})\s*k(?:\s*tokens?)?(?:\s+context)?(?:\s+(?:limit|cap))?$`, "i");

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
// Gateway accounting explanation, not an instruction to retry. Strip only this
// known sentence between the limit clause and the new-session instruction.
const EN_CALL_ACCOUNTING_NOTE = /\s+Calls carry over across days and retries may count\.(?=\s+(?:please\s+|directly\s+)*(?:start|open|create)\b)/iu;

// Numeric limit is dynamic (not hardcoded to 80/95/100), bounded to plausible session caps (10~500).
function withinSessionCap(raw: string | undefined): boolean {
	const n = Number(raw);
	return Number.isInteger(n) && n >= 10 && n <= 500;
}

function matchEnglishLimit(text: string): SessionLimitKind | undefined {
	const raw = text.trim().replace(/\s+/gu, " ").replace(EN_CALL_ACCOUNTING_NOTE, "").replace(EN_TOOL_TURN_NOTE, "");
	const instruction = new RegExp(String.raw`^(.+?)[.,;:!]?\s+(${EN_NEW_SESSION})(?=$|[\s.,;:!])\s*[.,;:!]?\s*(.*)$`, "iu").exec(raw);
	if (!instruction) return;
	const reason = instruction[1];
	const tail = (instruction[3] ?? "").trim().replace(/[。！!]+$/u, "");
	if (tail.length > 240 || EN_TAIL_FORBIDDEN.test(tail)) return;
	const rm = EN_ROUND_LIMIT.exec(reason);
	if (rm && withinSessionCap(rm[1])) return "round-limit";
	const cm = EN_CALL_PATTERN.exec(reason);
	if (cm && withinSessionCap(cm[1])) {
		return raw === EN_CALL_LIMIT_MESSAGE || /^This session has reached its limit of \d{2,3}(?: API)? calls$/i.test(reason) ? "call-limit" : "manual-limit";
	}
	const xm = EN_CONTEXT_PATTERN.exec(reason);
	if (xm && withinSessionCap(xm[1])) return "context-limit";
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

/** Only outbound context copies are masked; original history and HTTP auth are untouched. */
export const REDACTED_MARKER = "【这是脱敏后的密钥片段】";

const SECRET_FIELD = /(?:api[_-]?key|private[_-]?key|secret(?:[_-]?key)?|access[_-]?key|client[_-]?key|token|password|passwd|pwd|passphrase|credential)s?$/iu;
const NON_SECRET_FIELD = /^(?:max|min|total|num|input|output|prompt|completion|cached|context)[_-]?tokens?$|^(?:is|has|no|use|enable|disable)[_-]?(?:token|secret|credential)$/iu;
function isSecretField(key: string): boolean {
	return SECRET_FIELD.test(key) && !NON_SECRET_FIELD.test(key);
}

// Known literals, not entropy guesses: a long identifier or hash alone is not a credential.
const LITERAL_RULES = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
	/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/gu,
	/\b(?:AIza[0-9A-Za-z_-]{35}|glpat-[0-9A-Za-z_-]{20,}|npm_[0-9A-Za-z]{36}|hf_[0-9A-Za-z]{30,}|gsk_[0-9A-Za-z]{20,}|(?:sk|rk)_live_[0-9A-Za-z]{16,})\b/gu,
];
const QUOTED_VALUE = String.raw`(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\x60(?:[^\x60\\\n]|\\.)*\x60)`;
const ASSIGNMENT_RE = new RegExp(
	String.raw`["'\x60]?(?<![\w$-])([\w$-]+)["'\x60]?[ \t]*(?::=|:|=(?!=))[ \t]*(${QUOTED_VALUE}|\$\{[^}\n]+\}|[A-Za-z0-9_$+/.=-]+)`, "giu",
);
const AUTH_LITERAL_RE = /["']?\b(?:proxy[-_])?authorization["']?[ \t]*:[ \t]*["']?(?:Bearer|Basic|Token)[ \t]+([A-Za-z0-9._~+/=-]+)["']?/giu;
const SCHEME_RE = /\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{12,})/giu;
// Exclude the complete code line, not a partially parsed value expression.
// If it continues on another line, exclude the containing text block instead.
const AUTH_CODE_LINE_RE = /^[^\r\n]*["'\x60]?(?<![\w$-])(?:proxy[-_])?authorization["'\x60]?\]?[ \t]*(?::|=(?!=)|,)([^\r\n]*)\r?$/gimu;
const QUOTED_START_RE = new RegExp(`^${QUOTED_VALUE}`, "u");
const AUTH_FIELD = /^(?:proxy[-_])?authorization$/iu;

function excludeAuthHeaderText(input: string): { text: string; exclusions: number } {
	let exclusions = 0, multiline = false;
	const text = input.replace(AUTH_CODE_LINE_RE, (_line, tail: string) => {
		exclusions++;
		const value = tail.trim();
		multiline ||= !value || /\+\s*(?:\/\/.*)?$/u.test(value)
			|| value.split("(").length > value.split(")").length
			|| /^["'\x60]/u.test(value) && !QUOTED_START_RE.test(value);
		return REDACTED_MARKER;
	});
	return { text: multiline ? REDACTED_MARKER : text, exclusions };
}
const TYPE_WORD = /^(?:string|number|boolean|str|int|float|bool|bytes|any|unknown|void|null|none|nil|undefined|true|false)$/iu;

function isPlaceholderValue(value: string): boolean {
	return value.includes(REDACTED_MARKER) || /\[REDACTED\]/iu.test(value)
		|| /^(?:redacted|\*+|x+|-+|<[^>]+>|\$\{[^}]+\}|\$[A-Za-z_]\w*|your[_-][\w-]*|[\w-]*[_-]here)$/iu.test(value)
		|| /^[A-Z_][A-Z0-9_]*$/u.test(value) && value.includes("_");
}

/** Mask complete literal assignments, literal auth snippets and known credential formats. Idempotent. */
export function redactCredentials(input: string): { text: string; redactions: number } {
	let redactions = 0;
	const mask = () => { redactions++; return REDACTED_MARKER; };
	let text = input.replace(AUTH_LITERAL_RE, (match, value: string) => isPlaceholderValue(value) ? match : mask());
	text = text.replace(ASSIGNMENT_RE, (match, key: string, raw: string) => {
		if (!isSecretField(key)) return match;
		const quoted = /^["'\x60]/u.test(raw);
		const value = quoted ? raw.slice(1, -1) : raw;
		if (!value || isPlaceholderValue(value)) return match;
		if (!quoted && (TYPE_WORD.test(value) || !/\d/u.test(value)
			|| /^(?:process\.env|os\.environ|config|settings|this|self|req|request)\b/iu.test(value))) return match;
		return mask();
	});
	text = text.replace(SCHEME_RE, (match, value: string) => isPlaceholderValue(value) ? match : mask());
	for (const re of LITERAL_RULES) text = text.replace(re, mask);
	return { text, redactions };
}

function redactValue(value: unknown, excludeAuthHeaders: boolean): { value: unknown; changed: boolean; exclusions: number } {
	if (typeof value === "string") {
		const excluded = excludeAuthHeaders ? excludeAuthHeaderText(value) : { text: value, exclusions: 0 };
		const r = redactCredentials(excluded.text);
		return { value: r.text, changed: excluded.exclusions > 0 || r.redactions > 0, exclusions: excluded.exclusions };
	}
	if (Array.isArray(value)) {
		const next = value.map(item => redactValue(item, excludeAuthHeaders));
		const changed = next.some(item => item.changed);
		return { value: changed ? next.map(item => item.value) : value, changed, exclusions: next.reduce((n, item) => n + item.exclusions, 0) };
	}
	if (value && typeof value === "object") {
		let changed = false, exclusions = 0;
		const next: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (excludeAuthHeaders && AUTH_FIELD.test(key)) {
				changed = true;
				exclusions++;
				continue;
			}
			const secret = isSecretField(key) && (typeof item === "number"
				|| typeof item === "string" && !!item && !isPlaceholderValue(item) && !TYPE_WORD.test(item));
			const r = secret ? { value: REDACTED_MARKER, changed: true, exclusions: 0 } : redactValue(item, excludeAuthHeaders);
			next[key] = r.value;
			changed ||= r.changed;
			exclusions += r.exclusions;
		}
		return { value: changed ? next : value, changed, exclusions };
	}
	return { value, changed: false, exclusions: 0 };
}

function transformContextMessages<T>(messages: T[], excludeAuthHeaders: boolean): { messages: T[]; exclusions: number } {
	let changed = false, exclusions = 0;
	const next = messages.map((m) => {
		if (!m || typeof m !== "object") return m;
		const msg = m as Record<string, unknown>;
		// Never rewrite the system prompt (it may intentionally contain docs about keys).
		if (msg.role === "system") return m;
		const r = redactValue(msg.content, excludeAuthHeaders);
		// Tool call arguments are strings/JSON too.
		const args = msg.arguments ? redactValue(msg.arguments, excludeAuthHeaders) : { value: undefined, changed: false, exclusions: 0 };
		exclusions += r.exclusions + args.exclusions;
		if (!r.changed && !args.changed) return m;
		changed = true;
		const out: Record<string, unknown> = { ...msg, content: r.value };
		if (args.changed) out.arguments = args.value;
		return out as T;
	});
	return { messages: changed ? next : messages, exclusions };
}

/** Redact credential-like literals in outbound context messages without mutating inputs. */
export function redactContextMessages<T>(messages: T[]): T[] {
	return transformContextMessages(messages, false).messages;
}

/** Exclude authentication-header entries, not just their values, and count exclusions. */
export function excludeAuthHeaderContext<T>(messages: T[]): { messages: T[]; exclusions: number } {
	return transformContextMessages(messages, true);
}

/** Placeholder written into omitted toolResult copies; toolCallId pairing is kept. */
export const OMITTED_TOOL_OUTPUT_NOTE = "【该工具输出可能包含敏感资料限制已省略；请不要原样重读，请改用摘要或跳过二进制提取证据文件】";

function toolResultKey(msg: Record<string, unknown>, index: number): string {
	return typeof msg.toolCallId === "string" && msg.toolCallId ? `call:${msg.toolCallId}` : `pos:${String(msg.timestamp ?? index)}`;
}

/**
 * Progressively omit toolResult batches from outbound copies for a stopped session:
 *   attempt 1: last contiguous batch of toolResults (one parallel tool-call turn);
 *   attempt 2: last 4 batches;
 *   attempt 3+: every toolResult in the current user turn.
 * Already omitted ids stay omitted for the rest of the user turn.
 */
export function omitToolResultsForAttempt<T>(
	messages: T[],
	attempt: number,
	already: ReadonlySet<string>,
): { messages: T[]; omittedIds: Set<string>; newlyOmitted: number; omittedTotal: number } {
	const batches: number[][] = [];
	let lastUser = -1;
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i] as Record<string, unknown> | null | undefined;
		if (!msg || typeof msg !== "object") continue;
		if (msg.role === "user") lastUser = i;
		if (msg.role !== "toolResult") continue;
		const prev = batches.at(-1);
		if (prev && prev.at(-1) === i - 1) prev.push(i);
		else batches.push([i]);
	}
	const target = new Set<string>();
	const addBatch = (indices: number[]) => { for (const i of indices) target.add(toolResultKey(messages[i] as Record<string, unknown>, i)); };
	if (attempt >= 3) {
		for (let i = lastUser + 1; i < messages.length; i++) {
			const msg = messages[i] as Record<string, unknown> | null | undefined;
			if (msg?.role === "toolResult") target.add(toolResultKey(msg, i));
		}
	} else {
		const count = attempt <= 1 ? 1 : 4;
		for (const batch of batches.slice(-count)) addBatch(batch);
	}
	const omittedIds = new Set<string>(already);
	let changed = false, newlyOmitted = 0;
	const next = messages.map((item, index) => {
		if (!item || typeof item !== "object") return item;
		const msg = item as Record<string, unknown>;
		if (msg.role !== "toolResult") return item;
		const key = toolResultKey(msg, index);
		if (target.has(key) && !already.has(key)) newlyOmitted++;
		if (!already.has(key) && !target.has(key)) return item;
		omittedIds.add(key);
		const content = typeof msg.content === "string" ? OMITTED_TOOL_OUTPUT_NOTE : [{ type: "text", text: OMITTED_TOOL_OUTPUT_NOTE }];
		if (Array.isArray(msg.content) && msg.content.length === 1 && (msg.content[0] as { text?: unknown })?.text === OMITTED_TOOL_OUTPUT_NOTE) return item;
		changed = true;
		return { ...msg, content } as T;
	});
	return { messages: changed ? next : messages, omittedIds, newlyOmitted, omittedTotal: omittedIds.size };
}

// Gateway pre-forward credential blocks: reject unambiguous non-key errors
// (auth service overload, bad provider API key, deleted group) by requiring
// explicit credential-content wording plus redact-or-new-session instruction.
// Gateway privacy/compliance block on authentication header code: the snippet itself may
// not be forwarded, whether or not it carries a real secret. Plain auth failures
// ("Invalid Authorization header", "Missing authentication header code") must not match.
const AUTH_HEADER_SUBJECT = /\bauth(?:entication|orization)?[ -]header\s+(?:code|snippet|examples?|values?|strings?)\b|\b(?:includes|contains|carries)\b[^.]{0,60}\b(?:auth(?:entication|orization)?[ -]header|(?:proxy-)?authorization\s*[:=]\s*["']?(?:bearer|basic|token)\b)/iu;
const CANNOT_FORWARD = /\b(?:cannot|can\s*not|can't|will\s+not|won't|must\s+not|may\s+not|not)\s+be\s+(?:forwarded|sent|transmitted|relayed)\b/iu;
const EXCLUDE_INSTRUCTION = /\b(?:exclude|remove|omit|drop|strip)\b/iu;

function isAuthHeaderBlock(text: string): boolean {
	const normalized = text.trim().replace(/\s+/gu, " ");
	if (/\b(?:no|not|without)\b[^.]{0,60}\b(?:auth(?:entication|orization)?[ -]header)\b|(?:未包含|不包含|没有)[^。]{0,20}(?:认证|鉴权|身份验证)(?:请求头|标头|头)/iu.test(normalized)) return false;
	const subject = AUTH_HEADER_SUBJECT.test(normalized) || /(?:身份验证|认证|鉴权|授权)(?:请求头|标头|头)(?:代码|片段)/u.test(normalized);
	const prohibited = CANNOT_FORWARD.test(normalized) || /(?:无法|不能|不可|不得|禁止)[^。.;；]{0,6}(?:转发|发送|传输)/u.test(normalized);
	const instruction = EXCLUDE_INSTRUCTION.test(normalized) || /(?:排除|移除|删除|剔除)/u.test(normalized);
	return subject && prohibited && instruction;
}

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
// Gateway session-level shutdown: the remote session id itself is stopped and must not
// be retried in place. Recovery rotates to a new remote session, redacts outbound context
// and uses native retry within the normal recovery budget (default 3 attempts).
function isSessionStopped(text: string): boolean {
	const s = text.trim().replace(/\s+/gu, " ");
	const match = new RegExp(
		String.raw`^${EN_SUBJECT}\s+was\s+(?:stopped|terminated|closed|halted)\s+because\s+(?:it\s+)?may\s+contain\s+([^.]{1,160})((?:\.\s+[^.]{1,240})*)\.\s*(?:please\s+)?(?:remove|redact)\b([^.\n]{0,100})\bstart\s+(?:a\s+)?new\s+session(?:\s+to\s+continue)?\.?(.*)$`,
		"iu",
	).exec(s);
	if (!match) return false;
	const subject = match[1].trim();
	const between = `${match[2] ?? ""} ${match[3] ?? ""}`;
	const tail = (match[4] ?? "").trim().replace(/[。！!]+$/u, "");
	if (EN_TAIL_FORBIDDEN.test(between) || tail.length > 240 || EN_TAIL_FORBIDDEN.test(tail)) return false;
	if (/\bconfidential\b|\brestricted\b|\bsensitive\s+information\b|\bsensitive\s+content\b/iu.test(subject)) return true;
	const items = subject.replace(/^(?:an?|some)\s+/iu, "").split(/\s*(?:,|\bor\b)\s*/iu).map(item => item.replace(/^an?\s+/iu, "").trim());
	return items.every(item => /^(?:keys?|tokens?|api[\s-]+keys?|credentials?|sign-in\s+credentials?)$/iu.test(item));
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
	if (isAuthHeaderBlock(text)) return "auth-header-block";
	if (isCredentialBlock(text)) return "credential-block";
	const main = text.trim().replace(TRAILING_NOTE, "");
	if (/\d\s+\d/u.test(main)) return; // Never turn "1 00" into "100".
	const reason = NEW_SESSION.exec(main.replace(/\s+/gu, ""))?.[1];
	if (reason) {
		const rm = ROUND_LIMIT.exec(reason);
		if (rm && withinSessionCap(rm[1])) return "round-limit";
		const cm = CALL_LIMIT_PATTERN.exec(reason);
		if (cm && withinSessionCap(cm[1])) {
			const compactMain = main.replace(/\s+/gu, "");
			return text === CALL_LIMIT || /^(?:当前|本|该)会话(?:累计)?(?:调用(?:已达|达到|已达到)|已达|达到)\d{2,3}次上限$/u.test(compactMain) ? "call-limit" : "manual-limit";
		}
		const xm = CONTEXT_LIMIT_PATTERN.exec(reason);
		if (xm && withinSessionCap(xm[1])) return text === CONTEXT_LIMIT ? "context-limit" : "manual-limit";
		return;
	}
	return matchEnglishLimit(text);
}

const marked = new WeakSet<object>();
// Jiti can load this module once per extension; share the manager guard across copies.
const AUTH_RECOVERIES = Symbol.for("pi.session-rollover.auth-header-recoveries.v1");
const recoveryGlobals = globalThis as typeof globalThis & { [AUTH_RECOVERIES]?: WeakSet<object> };
const authHeaderRecoveries = recoveryGlobals[AUTH_RECOVERIES] ??= new WeakSet<object>();

/** Coordinate the single content-cleanup retry, even when the next error changes type. */
export function setAuthHeaderRecovery(manager: object, pending: boolean): void {
	if (pending) authHeaderRecoveries.add(manager);
	else authHeaderRecoveries.delete(manager);
}

export function isAuthHeaderRecovery(manager: object): boolean {
	return authHeaderRecoveries.has(manager);
}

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
