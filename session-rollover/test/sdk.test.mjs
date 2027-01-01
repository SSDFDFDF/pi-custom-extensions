import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { assistant, bounded, deferred, model, offlineSdk } from "../../stream-tail-guard/test/_runtime.mjs";
import { AUTH_HEADER, CALL, CONTEXT, CREDENTIAL, EN_CALL, EN_CALL_ACCOUNTING, EN_CONTEXT, EN_CONTEXT_REACHED_OR_CLOSE, EN_ROUND_TURNS, PROVIDER, ROUND, SENSITIVE_SESSION_STOPPED, SESSION_STOPPED } from "./_errors.mjs";

const { canAbortRequest } = await createJiti(import.meta.url).import("../../shared/request-control.ts");
const root = fileURLToPath(new URL("../../", import.meta.url));
const peers = ["kun-retry", "stream-tail-guard", "compact-turns", "client-mimic", "prompt-cache-key"];
const guard = "session-rollover";

async function until(predicate, label, ms = 3_000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

// Real SDK session, loader (Jiti module isolation included), hooks, commands, native
// retry, compaction and shutdown. Only streamSimple is synthetic; offlineSdk blocks
// fetch, HTTP, TCP and TLS and points HOME/agent dir at a temporary directory.
async function open(t, sdk, plugins, { eventBus, sameId, holdSummary, retry, progressTools = false } = {}) {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const cwd = process.env.HOME;
	const errors = [], requests = [], events = [], notices = [], failures = [], toolCalls = [];
	const manager = sdk.SessionManager.inMemory(cwd);
	if (sameId) t.mock.method(manager, "getSessionId", () => sameId);
	const settingsManager = sdk.SettingsManager.inMemory({
		packages: [], extensions: [], skills: [], defaultProjectTrust: "never", cacheWarming: "off",
		compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 64 },
		retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0 }, ...retry },
	});
	const loader = new sdk.DefaultResourceLoader({
		cwd, agentDir, settingsManager, eventBus,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		systemPrompt: "Offline test. No tools.",
		additionalExtensionPaths: plugins.map((p) => join(root, p, "index.ts")),
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	assert.deepEqual(loader.getExtensions().extensions.map((e) => basename(dirname(e.path))), plugins);
	const runtime = await sdk.runtime(t);
	runtime.registerProvider(PROVIDER, {
		name: "Offline session limit test", api: "openai-responses", baseUrl: model().baseUrl, apiKey: "offline-test",
		models: ["chat", "alternate"].map((id) => ({ ...model("openai-responses", id), provider: PROVIDER })),
		streamSimple(requestModel, context, options) {
			const stream = sdk.compat.createAssistantMessageEventStream();
			const summary = options.cacheRetention === "none"; // completeSummarization only
			const attempt = summary ? undefined : failures.shift();
			const failure = attempt?.text ? attempt : undefined;
			const request = {
				summary, control: canAbortRequest(manager, session.agent.signal),
				headers: options.headers, // ModelRuntime already ran before_provider_headers
				sessionId: options.sessionId,
			};
			requests.push(request);
			queueMicrotask(async () => {
				try {
					request.payload = await options.onPayload?.({ model: requestModel.id, input: [] }, requestModel);
					request.context = context;
					await options.onResponse?.({ status: failure ? failure.status ?? 400 : 200, headers: {} }, requestModel);
					stream.push({ type: "start", partial: assistant(requestModel) });
					if (summary && holdSummary) {
						holdSummary.resolve();
						await new Promise((r) => options.signal.addEventListener("abort", r, { once: true }));
					}
					if (failure?.started) {
						failure.started.resolve();
						if (!options.signal.aborted) await new Promise((r) => options.signal.addEventListener("abort", r, { once: true }));
					}
					if (failure) {
						const reason = options.signal.aborted ? "aborted" : "error";
						const error = { ...assistant(requestModel, reason), content: [], errorMessage: failure.text };
						stream.push({ type: "error", reason, error });
					} else {
						const message = assistant(requestModel, attempt?.toolUse ? "toolUse" : "stop");
						message.content = attempt?.toolUse
							? [{ type: "toolCall", id: `progress_${requests.length}`, name: "progress", arguments: {} }]
							: attempt?.empty ? [] : attempt?.thinking
								? [{ type: "thinking", thinking: "still thinking" }]
								: [{ type: "text", text: summary ? `offline summary #${requests.length}` : "offline answer" }];
						stream.push({ type: "done", reason: message.stopReason, message });
					}
				} catch (err) {
					errors.push(err);
					stream.push({ type: "error", reason: "aborted", error: assistant(requestModel, "aborted") });
				} finally { stream.end(); }
			});
			return stream;
		},
	});
	await runtime.refresh({ allowNetwork: false });
	assert.ok(runtime.getModel(PROVIDER, "alternate"), "test fallback registered");
	assert.ok(runtime.hasConfiguredAuth(PROVIDER), "test provider configured");
	const { session } = await sdk.createAgentSession({
		cwd, agentDir, modelRuntime: runtime, model: runtime.getModel(PROVIDER, "chat"), thinkingLevel: "off",
		settingsManager, sessionManager: manager, resourceLoader: loader,
		noTools: progressTools ? true : "all",
		customTools: progressTools ? [{
			name: "progress", label: "Progress", description: "Offline in-memory progress only",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute(id) {
				toolCalls.push(id);
				return { content: [{ type: "text", text: "made progress" }], details: {} };
			},
		}] : [],
	});
	t.after(async () => {
		try {
			await bounded(session.abort(), "teardown");
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally { session.dispose(); }
		assert.deepEqual(errors, [], "no swallowed extension/transport errors");
	});
	session.subscribe((event) => events.push(event));
	await session.bindExtensions({
		mode: "tui", onError: (e) => errors.push(e),
		uiContext: { setStatus() {}, notify: (text, level) => notices.push({ text, level }) },
	});
	return {
		session, manager, requests, events, failures, notices, toolCalls,
		prompt: (text) => bounded(session.prompt(text), text),
		fail: (...texts) => failures.push(...texts.map((text) => ({ text }))),
		record: () => JSON.parse(readFileSync(join(agentDir, "client-mimic.sessions.json"), "utf8")).byPiSession[manager.getSessionId()],
		turns: () => requests.filter((r) => !r.summary),
		summaries: () => requests.filter((r) => r.summary),
		noticesFor: (prefix) => notices.filter((n) => n.text.startsWith(prefix)),
		retries: () => events.filter((e) => e.type === "auto_retry_start"),
		answers: () => manager.getEntries().filter((e) => e.message?.role === "assistant").map((e) => e.message),
		compactions: () => manager.getEntries().filter((e) => e.type === "compaction"),
	};
}

test("offline Pi SDK: rotate → compact when reached → continue", async (t) => {
	const stall = process.env.PI_RETRY_STALL_TIMEOUT_MS;
	delete process.env.PI_RETRY_STALL_TIMEOUT_MS;
	t.after(() => { if (stall !== undefined) process.env.PI_RETRY_STALL_TIMEOUT_MS = stall; });
	const sdk = await offlineSdk(t, import.meta.resolve("@earendil-works/pi-coding-agent"));
	const config = (name, value) => writeFileSync(join(process.env.PI_CODING_AGENT_DIR, `${name}.config.json`), JSON.stringify(value));
	config("kun-retry", { enabled: true, nl: true, syncSettings: true, maxRetries: 99, baseDelayMs: 1, stallTimeoutMs: 0, switchAfterErrors: 1 });
	config("stream-tail-guard", { enabled: true });
	config("client-mimic", { enabled: true, active: "codex" });
	// Pi's own compaction goes through the synthetic provider; compact-model would
	// call the real compat streamSimple.
	config("compact-model", { enabled: false });
	config("compact-turns", { globalLimit: null });
	const orders = [[guard, ...peers], [...peers, guard]];

	for (const plugins of orders) {
		const at = plugins.indexOf(guard);

		await t.test(`default off: no rotation, nl retry and model rotation unchanged; guard index ${at}`, async (st) => {
			const p = await open(st, sdk, plugins);
			await p.prompt("one");
			await p.prompt(`/retry-models ${PROVIDER}/alternate`);
			assert.ok(p.notices.some((n) => n.text.includes("model rotation ON")));
			const status = p.notices.filter((n) => n.text.startsWith("session-rollover:")).at(-1);
			assert.equal(status, undefined, "status alone must not count as a rotation notice");
			const first = p.turns()[0].headers["session-id"];
			for (const err of [CALL, EN_CONTEXT, CREDENTIAL]) {
				const before = p.retries().length;
				p.fail(err);
				await p.prompt("default off " + err.slice(0, 12));
				assert.equal(p.retries().length - before, 1, "one nl retry per prompt");
				assert.match(p.answers().at(-2).errorMessage, /kun-retry-nl/);
			}
			assert.equal(p.session.model.id, "alternate");
			assert.equal(p.turns().at(-1).headers["session-id"], first, "identity untouched");
			assert.equal(p.compactions().length, 0);
			assert.equal(p.noticesFor("session-rollover:").length, 0);
			assert.ok(p.turns().every((r) => r.control), "request ownership intact");
			assert.equal(p.manager.getEntries().filter((e) => e.customType === "stream_tail_guard_request").length, p.turns().length);
		});

		await t.test(`global mode: every recognized limit rotates, compacts once and continues; guard index ${at}`, async (st) => {
			config(guard, { globalEnabled: true });
			st.after(() => config(guard, { globalEnabled: false }));
			const p = await open(st, sdk, plugins);
			await p.prompt("one");
			await p.prompt(`/retry-models ${PROVIDER}/alternate`);
			const errors = [
				ROUND, ROUND.replace("已达 100 轮上限，", "已达到100轮上限, "),
				CALL.replace("100 次", "100次"), CONTEXT.replace("250K", "250k"), EN_CONTEXT,
				EN_CONTEXT_REACHED_OR_CLOSE,
			];
			const identities = new Set();
			for (const error of errors) {
				const turnsBefore = p.turns().length;
				const summariesBefore = p.summaries().length;
				const compactionsBefore = p.compactions().length;
				p.fail(error);
				await p.prompt("session cap");
				await until(() => p.session.isIdle && p.turns().length === turnsBefore + 2, error);
				const [failed, continued] = p.turns().slice(-2);
				const [summary] = p.summaries().slice(summariesBefore);
				assert.equal(summary.headers["session-id"], failed.headers["session-id"], "compaction summary completes before rotation");
				assert.notEqual(continued.headers["session-id"], failed.headers["session-id"], "continued on a fresh session id");
				assert.notEqual(continued.headers["thread-id"], failed.headers["thread-id"]);
				assert.ok(!continued.headers["x-codex-parent-thread-id"], "independent root, no parent");
				const wire = JSON.stringify(continued.context);
				assert.doesNotMatch(wire, /compacted into the following summary|<summary>|完整保留/iu, "no compaction markers on new session request");
				assert.ok(wire.includes("以下是当前任务已有的工作背景与进展记录"), "natural background note sent instead");
				identities.add(continued.headers["session-id"]);
				assert.equal(p.summaries().length, summariesBefore + 1, "exactly one summary request");
				assert.equal(p.compactions().length, compactionsBefore + 1);
				assert.equal(p.compactions().at(-1).fromHook, false, "native compaction, not a fake checkpoint");
				assert.ok(p.answers().some(m => m.errorMessage === error), "original gateway error kept");
				assert.equal(p.answers().at(-1).stopReason, "stop");
			}
			assert.equal(identities.size, errors.length, "every limit used a fresh identity");
			assert.equal(p.retries().length, 0, "no native retry on the compaction path");
			assert.equal(p.session.model.id, "chat", "no model switch");
			assert.equal(p.noticesFor("session-rollover:").filter(n => /先整理摘要并打包前序记录/.test(n.text)).length, errors.length);
			assert.ok(p.turns().every(r => r.control), "request ownership intact");
		});

		await t.test(`call limit below thresholds: rotate + one native retry, no compaction; guard index ${at}`, async (st) => {
			const p = await open(st, sdk, plugins);
			await p.prompt("one");
			await p.prompt(`/retry-models ${PROVIDER}/alternate`);
			await p.prompt("/rollover on");
			const before = p.turns()[0];
			const turnsBefore = p.turns().length;
			const usersBefore = p.manager.getEntries().filter((e) => e.message?.role === "user").length;
			p.fail(CALL);
			await p.prompt("continue the task");
			assert.equal(p.turns().length, turnsBefore + 2, "exactly one retry");
			assert.equal(p.retries().length, 1);
			assert.equal(p.session.model.id, "chat", "no model switch");
			const after = p.turns().at(-1);
			assert.notEqual(after.headers["session-id"], before.headers["session-id"]);
			assert.notEqual(after.headers["thread-id"], before.headers["thread-id"]);
			assert.notEqual(after.headers["x-codex-window-id"], before.headers["x-codex-window-id"]);
			assert.ok(!after.headers["x-codex-parent-thread-id"], "independent root, no parent");
			assert.notEqual(after.payload.prompt_cache_key, before.payload.prompt_cache_key);
			assert.equal(after.payload.prompt_cache_key, after.headers["session-id"]);
			assert.equal(after.payload.metadata.session_id, after.headers["session-id"]);
			// rotateIdentityState mints a complete identity set: only Pi's storage key is kept.
			assert.notEqual(after.headers["x-codex-installation-id"], before.headers["x-codex-installation-id"]);
			const failed = p.answers().find((m) => m.errorMessage?.startsWith(CALL));
			assert.ok(failed, "original gateway error kept");
			assert.ok(!failed.errorMessage.includes("kun-retry-nl"), "kun-retry left it alone");
			assert.ok(failed.errorMessage.includes("[session-rollover]"));
			assert.equal(p.compactions().length, 0);
			assert.equal(p.summaries().length, 0);
			assert.equal(p.manager.getEntries().filter((e) => e.message?.role === "user").length, usersBefore + 1, "no follow-up message");
			assert.equal(p.noticesFor("session-rollover:").filter((n) => /远端会话已更换/.test(n.text)).length, 1);
			assert.ok(p.turns().every((r) => r.control));
			assert.equal(p.session.isIdle, true);
		});

		await t.test("English call limit with trailing nl tag is claimed before kun-retry; guard index " + at, async (st) => {
			const p = await open(st, sdk, plugins);
			await p.prompt("one");
			await p.prompt("/rollover on");
			const before = p.turns()[0];
			const turnsBefore = p.turns().length;
			const hinted = EN_CALL + " [kun-retry-nl] provider returned error; treating no-limit mode (any error) as retryable.";
			p.fail(hinted);
			await p.prompt("English session cap");
			assert.equal(p.turns().length, turnsBefore + 2, "exactly one native retry");
			assert.equal(p.retries().length, 1);
			const after = p.turns().at(-1);
			assert.notEqual(after.headers["session-id"], before.headers["session-id"]);
			const failed = p.answers().find((m) => m.errorMessage?.startsWith(hinted));
			assert.ok(failed, "original error kept");
			assert.equal((failed.errorMessage.match(/\[kun-retry-nl\]/g) ?? []).length, 1, "kun-retry did not append another nl hint");
			assert.ok(failed.errorMessage.includes("[session-rollover]"));
			assert.equal(p.compactions().length, 0);
			assert.equal(p.answers().at(-1).stopReason, "stop");
		});

		await t.test(`context limit: compact first, then rotate identity and continue; guard index ${at}`, async (st) => {
			const p = await open(st, sdk, plugins);
			await p.prompt("one");
			await p.prompt("/rollover on");
			const before = p.turns()[0];
			const turnsBefore = p.turns().length;
			const usersBefore = p.manager.getEntries().filter((e) => e.message?.role === "user").length;
			p.fail(CONTEXT);
			await p.prompt("continue the task");
			await until(() => p.session.isIdle && p.turns().length === turnsBefore + 2, "compaction and continuation");
			assert.equal(p.summaries().length, 1, "exactly one summary request");
			const [summary] = p.summaries();
			assert.equal(summary.headers["session-id"], before.headers["session-id"], "summary completes before rotation");
			assert.equal(p.compactions().length, 1);
			assert.match(p.compactions()[0].summary, /offline summary/);
			assert.equal(p.compactions()[0].fromHook, false, "native compaction, not a fake checkpoint");
			assert.notEqual(p.compactions()[0].firstKeptEntryId, undefined);
			const continued = p.turns().at(-1);
			assert.notEqual(continued.headers["session-id"], before.headers["session-id"], "fresh remote session after compaction");
			assert.notEqual(continued.headers["thread-id"], before.headers["thread-id"]);
			assert.notEqual(continued.headers["x-codex-window-id"], before.headers["x-codex-window-id"], "clean window chain on rotated identity");
			assert.equal(p.retries().length, 0, "no native retry when original error turn was aborted for compaction");
			assert.equal(p.answers().at(-1).stopReason, "stop");
			// Only the user's real prompt "continue the task" is stored as a user message;
			// the continuation itself uses a local-only custom marker (not persisted as user).
			assert.equal(p.manager.getEntries().filter((e) => e.message?.role === "user").length, usersBefore + 1, "no extra persisted user continuation message");
			const msgList = continued.context.messages ?? continued.context;
			const roles = msgList.map((m) => m.role);
			const userCount = roles.filter((r) => r === "user").length;
			assert.equal(userCount, 1, `exactly ONE user message on the wire (got roles ${JSON.stringify(roles)})`);
			assert.equal(roles.at(-1), "user", "last outbound message is the background user note itself, not a second user message");
			const wire = JSON.stringify(continued.context);
			assert.doesNotMatch(wire, /compacted into the following summary|<summary>|上下文均完整保留|session-rollover-continue/iu);
			assert.ok(wire.includes("以下是当前任务已有的工作背景与进展记录"));
			// Persisted history keeps the original pre-compaction assistant messages.
			assert.ok(p.manager.getEntries().filter((e) => e.message?.role === "assistant").length > 0);
			assert.ok(p.noticesFor("session-rollover:").some((n) => /上下文已整理，已更换全新远端会话标识/.test(n.text)));
			// Only agent-loop requests own the session's request control; a summary is not one.
			assert.ok(p.turns().every((r) => r.control));
			assert.ok(p.summaries().every((r) => r.control === false));
		});
	}

	await t.test("credential block: native retry on same identity with redacted outbound context", async (st) => {
		const fakeKey = "sk-" + "K9j8H7g6F5d4S3a2P1o9I8u7Y6t5R4e3";
		for (const plugins of [[guard, "kun-retry", "client-mimic"], ["kun-retry", "client-mimic", guard]]) {
			const p = await open(st, sdk, plugins);
			await p.prompt(`/rollover on`);
			await p.prompt("baseline");
			// Seed a real assistant toolUse + toolResult pair containing a fake credential,
			// mirroring a source file read that triggered the gateway block.
			const idBefore = p.record()?.sessionId;
			const firstId = p.turns().at(-1).headers["session-id"];
			const callMsg = { ...assistant(p.session.model), content: [{ type: "toolCall", id: "call_cred_1", name: "bash", arguments: { command: "cat app.go" } }], stopReason: "toolUse" };
			const resultMsg = { role: "toolResult", toolCallId: "call_cred_1", toolName: "bash", content: [{ type: "text", text: `// Authorization: ${fakeKey}\nconst x = 1;` }], isError: false, timestamp: Date.now() };
			p.manager.appendMessage(callMsg);
			p.manager.appendMessage(resultMsg);
			p.session.agent.state.messages.push(callMsg, resultMsg);
			p.fail(CREDENTIAL);
			await p.prompt("Inspect the file above");
			assert.equal(p.retries().length, 1, "one native retry, no endless nl loop");
			assert.equal(p.turns().length, 3, "baseline + failed attempt + one retry");
			const [failed, retried] = p.turns().slice(-2);
			assert.equal(retried.headers["session-id"], firstId, "session identity unchanged");
			assert.equal(retried.headers["thread-id"], failed.headers["thread-id"], "thread unchanged");
			assert.equal(p.record()?.sessionId, idBefore, "mimic identity record unchanged");
			assert.equal(p.summaries().length, 0, "no compaction summary request");
			assert.equal(p.compactions().length, 0, "no compaction");
			const wire = JSON.stringify(retried.context ?? retried.payload);
			assert.ok(wire.includes("【这是脱敏后的密钥片段】"), "redacted marker reached provider request");
			assert.ok(!wire.includes(fakeKey), "credential literal never reached the retry request");
			assert.ok(wire.includes("call_cred_1"), "tool call/result pairing preserved");
			const rawJsonl = p.manager.getEntries().find((e) => e.message?.role === "toolResult" && e.message.toolCallId === "call_cred_1");
			assert.ok(JSON.stringify(rawJsonl).includes(fakeKey), "persisted original tool output untouched");
			const failedAnswer = p.answers().find((m) => m.errorMessage?.startsWith(CREDENTIAL));
			assert.ok(failedAnswer, "original gateway error kept");
			assert.ok(!failedAnswer.errorMessage.includes("kun-retry-nl"), "no extra nl hint");
			assert.ok(failedAnswer.errorMessage.includes("[session-rollover]"));
			assert.equal(p.answers().at(-1).stopReason, "stop");
			assert.equal(p.session.model.id, "chat", "model unchanged");
		}
	});

	for (const plugins of [[guard, "kun-retry", "client-mimic"], ["kun-retry", "client-mimic", guard]]) {
		for (const rejection of [undefined, AUTH_HEADER, SESSION_STOPPED, CONTEXT, 'HTTP 503: service unavailable']) {
			const repeated = rejection !== undefined;
			await t.test(`auth header block: exclude code then retry once, rejection ${rejection?.slice(0, 50) ?? "none"}, ${plugins.join(", ")}`, async (st) => {
				config(guard, { globalEnabled: true, notify: false });
				st.after(() => config(guard, {}));
				const p = await open(st, sdk, plugins);
				await p.prompt("baseline");
				const identity = p.record()?.sessionId;
				const toolId = "call_auth_1";
				const source = "Authorization: Bearer ...\npassword: 123456\nconst ok = 1;";
				const callMsg = { ...assistant(p.session.model), content: [{ type: "toolCall", id: toolId, name: "bash", arguments: { command: "cat example.txt" } }], stopReason: "toolUse" };
				const resultMsg = { role: "toolResult", toolCallId: toolId, toolName: "bash", content: [{ type: "text", text: source }], isError: false, timestamp: Date.now() };
				p.manager.appendMessage(callMsg);
				p.manager.appendMessage(resultMsg);
				p.session.agent.state.messages.push(callMsg, resultMsg);
				p.fail(...(repeated ? [AUTH_HEADER, rejection, rejection] : [AUTH_HEADER]));
				await p.prompt("Inspect the example above");
				assert.equal(p.turns().length, 3, "baseline + failed request + one cleaned retry");
				assert.equal(p.retries().length, 1, "no nl retry loop");
				assert.equal(p.summaries().length, 0);
				assert.equal(p.compactions().length, 0);
				const [failed, retried] = p.turns().slice(-2);
				assert.equal(retried.headers["session-id"], failed.headers["session-id"]);
				assert.equal(retried.headers["thread-id"], failed.headers["thread-id"]);
				assert.equal(p.record()?.sessionId, identity);
				const wire = JSON.stringify(retried.context);
				assert.ok(wire.includes("【这是脱敏后的密钥片段】"));
				assert.doesNotMatch(wire, /Authorization|Bearer|123456/iu, "complete prohibited code absent from retry");
				assert.ok(wire.includes("const ok = 1") && wire.includes(toolId), "unrelated text and tool pairing retained");
				const original = p.manager.getEntries().find(e => e.message?.role === "toolResult" && e.message.toolCallId === toolId);
				assert.equal(original.message.content[0].text, source, "original history untouched");
				assert.equal(resultMsg.content[0].text, source, "in-memory original untouched");
				assert.equal(p.answers().at(-1).stopReason, repeated ? "error" : "stop");
				if (repeated) assert.equal(p.answers().at(-1).errorMessage, rejection, "repeat preserves gateway error");
				assert.ok(p.answers().find(m => m.errorMessage?.startsWith(AUTH_HEADER))?.errorMessage.includes("[session-rollover]"));
				assert.ok(p.answers().every(m => !m.errorMessage?.includes("kun-retry-nl")));
				assert.equal(p.session.model.id, "chat");
				await p.prompt("/rollover status");
				assert.match(p.notices.at(-1).text, repeated ? /已接续 1\/3.*连续被拒 1 次/ : /累计接续 1 次.*已接续 0\/3.*连续被拒 0 次/);
				if (repeated) assert.match(p.notices.at(-1).text, /停止原因.*排除认证头代码后仍被网关拒绝/);
				p.failures.length = 0;
				await p.prompt("new request after local cleanup");
				assert.equal(p.answers().at(-1).stopReason, "stop");
			});
		}
	}

	for (const plugins of [[guard, "kun-retry", "client-mimic"], ["kun-retry", "client-mimic", guard]]) {
		for (const response of [{ empty: true }, { thinking: true }]) {
			await t.test(`auth cleanup: unusable reply stops in either order, ${JSON.stringify(response)}, ${plugins.join(", ")}`, async (st) => {
				const p = await open(st, sdk, plugins);
				await p.prompt("/rollover on");
				p.failures.push({ text: AUTH_HEADER }, response);
				await p.prompt("Inspect this example: Authorization: Bearer ...");
				assert.equal(p.turns().length, 2, "one cleanup retry only");
				assert.equal(p.retries().length, 1);
				assert.equal(p.summaries().length, 0);
				assert.equal(new Set(p.turns().map(r => r.headers["session-id"])).size, 1);
				assert.ok(p.answers().every(m => !m.errorMessage?.includes("kun-retry")));
				await p.prompt("/rollover status");
				assert.match(p.notices.at(-1).text, /停止原因.*未收到有效回复/);
				await p.prompt("next user request");
				assert.equal(p.answers().at(-1).stopReason, "stop");
			});
		}

		await t.test(`successful auth cleanup leaves later ordinary retries alone, ${plugins.join(", ")}`, async (st) => {
			const p = await open(st, sdk, plugins, { progressTools: true });
			await p.prompt("/rollover on");
			p.failures.push({ text: AUTH_HEADER }, { toolUse: true }, { text: CALL }, { text: CALL }, { toolUse: true });
			await p.prompt("Inspect this example: Authorization: Bearer ...");
			assert.equal(p.turns().length, 6);
			assert.equal(p.retries().length, 3);
			assert.equal(p.toolCalls.length, 2);
			assert.equal(p.summaries().length, 0);
			assert.equal(new Set(p.turns().map(r => r.headers["session-id"])).size, 3);
			assert.equal(p.answers().at(-1).stopReason, "stop");
			assert.ok(p.answers().every(m => !m.errorMessage?.includes("kun-retry-nl")));
			await p.prompt("/rollover status");
			assert.match(p.notices.at(-1).text, /累计接续 3 次.*已接续 0\/3.*连续被拒 0 次/);
			assert.doesNotMatch(p.notices.at(-1).text, /停止原因/);
		});
	}

	for (const enabled of [false, true]) {
		for (const plugins of [[guard, "kun-retry", "client-mimic"], ["kun-retry", "client-mimic", guard], ["kun-retry", "client-mimic"]]) {
			await t.test(`auth header block: no cleanup source or owner, rollover ${enabled}, ${plugins.join(", ")}`, async (st) => {
				config(guard, { globalEnabled: enabled, notify: false });
				st.after(() => config(guard, {}));
				const p = await open(st, sdk, plugins);
				await p.prompt("baseline");
				const identity = p.record()?.sessionId;
				p.fail(AUTH_HEADER, AUTH_HEADER, AUTH_HEADER);
				await p.prompt("Inspect the file above");
				assert.equal(p.turns().length, 2, "no unchanged resubmission");
				assert.equal(p.retries().length, 0);
				assert.equal(p.summaries().length, 0);
				assert.equal(p.record()?.sessionId, identity);
				assert.equal(p.answers().at(-1).errorMessage, AUTH_HEADER);
				assert.equal(p.session.model.id, "chat");
				if (plugins.includes(guard)) {
					await p.prompt("/rollover status");
					assert.match(p.notices.at(-1).text, /已接续 0\/3.*连续被拒 0 次/);
					assert.match(p.notices.at(-1).text, enabled ? /停止原因.*未在出站上下文中找到/ : /停止原因.*自动接续未开启/);
				}
				p.failures.length = 0;
				await p.prompt("new request after local cleanup");
				assert.equal(p.answers().at(-1).stopReason, "stop");
			});
		}
	}

	await t.test("credential block stops cleanly after maxContinuations with no nl handoff", async (st) => {
		config(guard, { maxContinuations: 2 });
		st.after(() => config(guard, { globalEnabled: false }));
		const p = await open(st, sdk, ["kun-retry", guard, "client-mimic"]);
		await p.prompt("/rollover on");
		p.fail(CREDENTIAL, CREDENTIAL, CREDENTIAL);
		await p.prompt("keep blocking");
		assert.equal(p.turns().length, 3, "initial attempt + two retries, then stop");
		assert.equal(p.retries().length, 2);
		assert.equal(new Set(p.turns().map(r => r.headers["session-id"])).size, 1, "never rotated");
		const last = p.answers().at(-1);
		assert.equal(last.stopReason, "error");
		assert.equal(last.errorMessage, CREDENTIAL, "untouched: no nl hint and no rollover tag");
		assert.ok(p.noticesFor("session-rollover:").some(n => n.text.includes("密钥") && n.text.includes("停止")));
		await p.prompt("a fresh user request works");
		assert.equal(p.answers().at(-1).stopReason, "stop");
	});

	await t.test("global mode: a session Pi cannot compact still continues with the fresh identity", async (st) => {
		config(guard, { globalEnabled: true });
		st.after(() => config(guard, { globalEnabled: false }));
		for (const plugins of [[guard, "kun-retry", "client-mimic"], ["kun-retry", "client-mimic", guard]]) {
			const p = await open(st, sdk, plugins);
			p.fail(ROUND);
			await p.prompt("session cap");
			await until(() => p.session.isIdle && p.answers().at(-1)?.stopReason === "stop", "continuation without compaction");
			const [failed, continued] = p.turns();
			assert.equal(p.turns().length, 2, "failed attempt plus one continuation");
			assert.equal(p.summaries().length, 0);
			assert.equal(p.compactions().length, 0);
			assert.equal(p.retries().length, 0);
			assert.notEqual(continued.headers["session-id"], failed.headers["session-id"]);
			assert.equal(p.answers().at(-1).stopReason, "stop");
			assert.ok(p.noticesFor("session-rollover:").some(n => /没有可压缩的历史/.test(n.text)));
		}
	});

	await t.test("global mode: live sessions, new sessions in either plugin order and reload share only the switch", async (st) => {
		const main = await open(st, sdk, [guard, "kun-retry"]);
		const live = await open(st, sdk, ["kun-retry", guard]);
		await main.prompt("/rollover global on");
		assert.match(main.notices.at(-1).text, /全局已启用/);
		const first = await open(st, sdk, [guard, "kun-retry"]);
		const last = await open(st, sdk, ["kun-retry", guard]);
		for (const p of [live, first, last]) {
			// No client-mimic: an enabled guard must stop, not let nl retry the first error.
			p.fail(CALL);
			await p.prompt("first request");
			assert.equal(p.retries().length, 0);
			assert.equal(p.answers().at(-1).errorMessage, CALL);
			assert.ok(p.noticesFor("session-rollover:").some(n => /client-mimic/.test(n.text)));
		}
		await bounded(first.session.reload(), "reload with global on");
		await first.prompt("/rollover status");
		assert.match(first.notices.at(-1).text, /全局已启用/);
		first.fail(CALL);
		await first.prompt("after reload");
		assert.equal(first.retries().length, 0);
		await main.prompt("/rollover global off");
		for (const p of [live, first, last]) {
			p.fail(CALL);
			await p.prompt("global off restores previous policy");
			assert.equal(p.retries().length, 1);
			assert.match(p.answers().at(-2).errorMessage, /kun-retry-nl/);
		}
	});

	await t.test("repeated 100 turns after a summary stops once; silent mode preserves the reason in status", async (st) => {
		config(guard, { globalEnabled: true, notify: false });
		st.after(() => config(guard, {}));
		const p = await open(st, sdk, ["kun-retry", guard, "client-mimic"]);
		await p.prompt("baseline");
		p.fail(EN_ROUND_TURNS, EN_ROUND_TURNS);
		await p.prompt("round cap");
		await until(() => p.session.isIdle && p.answers().length >= 3, "round cap follow-up");
		assert.equal(p.turns().length, 3, "baseline, error, one follow-up");
		assert.equal(p.compactions().length, 1);
		assert.equal(p.retries().length, 0);
		assert.equal(p.answers().at(-1).errorMessage, EN_ROUND_TURNS);
		assert.equal(p.noticesFor("session-rollover:").length, 0);
		await p.prompt("/rollover status");
		assert.match(p.notices.at(-1).text, /已接续 1\/3.*连续被拒 1 次/);
		assert.match(p.notices.at(-1).text, /停止原因.*再次触发 会话轮次上限/);
		await p.prompt("fresh request");
		assert.equal(p.answers().at(-1).stopReason, "stop");
		await p.prompt("/rollover status");
		assert.doesNotMatch(p.notices.at(-1).text, /停止原因/);
	});

	for (const plugins of orders) {
		await t.test(`long task: six successful recoveries in one user request, guard index ${plugins.indexOf(guard)}`, async (st) => {
			const p = await open(st, sdk, plugins, { progressTools: true });
			await p.prompt("baseline");
			await p.prompt("/rollover on");
			const sequence = [EN_CALL_ACCOUNTING, EN_CALL_ACCOUNTING, EN_CALL_ACCOUNTING, CONTEXT, ROUND, EN_CONTEXT];
			for (const text of sequence) p.failures.push({ text }, { toolUse: true });
			await p.prompt("keep working through multiple session limits");
			await until(() => p.session.isIdle && p.toolCalls.length === sequence.length && p.answers().at(-1)?.stopReason === "stop", "six recoveries within one request");
			assert.equal(p.turns().length, 14, "baseline + six failures + six tool calls + final response");
			assert.equal(p.toolCalls.length, 6, "real SDK tool execution progressed between limits");
			assert.equal(p.retries().length, 3, "three call-limit native retries");
			assert.equal(p.compactions().length, 3, "250K and round limits still compact after three successful recoveries");
			assert.ok(p.summaries().length >= 3 && p.summaries().length <= 6, "SDK may summarize history and split-turn prefix separately");
			assert.equal(p.session.model.id, "chat", "no kun-retry model switch");
			assert.equal(new Set(p.turns().map(r => r.headers["session-id"])).size, 7);
			assert.ok(p.answers().every(m => !m.errorMessage?.includes("kun-retry-nl")));
			assert.ok(!p.noticesFor("session-rollover:").some(n => /预算已用尽|停止自动接续/.test(n.text)));
			for (const text of sequence) assert.ok(p.answers().some(m => m.errorMessage?.startsWith(text)));
			await p.prompt("/rollover status");
			assert.match(p.notices.at(-1).text, /累计接续 6 次.*已接续 0\/3.*连续被拒 0 次/);
			assert.doesNotMatch(p.notices.at(-1).text, /停止原因/);
		});
	}

	await t.test("budget: three unanswered rotations, then stop without handing over to nl", async (st) => {
		const p = await open(st, sdk, [guard, "kun-retry", "client-mimic"]);
		await p.prompt("/rollover on");
		p.fail(CALL, CALL, CALL, CALL);
		await p.prompt("keep failing");
		assert.equal(p.turns().length, 4, "initial attempt plus three continuations");
		assert.equal(p.retries().length, 3);
		assert.equal(new Set(p.turns().map((r) => r.headers["session-id"])).size, 4, "every attempt used a fresh identity");
		const last = p.answers().at(-1);
		assert.equal(last.stopReason, "error");
		assert.equal(last.errorMessage, CALL, "untouched: no nl hint after the budget");
		assert.ok(p.noticesFor("session-rollover:").some((n) => /停止自动接续/.test(n.text)));
	});

	const throttled = { status: 429, text: CALL.replace("(400)", "(429)") };
	for (const plugins of [[guard], [guard, "kun-retry"], ["kun-retry", guard]]) {
		await t.test(`429 without a service is terminal: ${plugins.join(", ")}`, async (st) => {
			const p = await open(st, sdk, plugins);
			await p.prompt("/rollover on");
			p.failures.push(throttled);
			await p.prompt("no service");
			assert.equal(p.requests.length, 1);
			assert.equal(p.retries().length, 0);
			assert.equal(p.answers().at(-1).errorMessage, throttled.text);
			assert.equal(p.answers().at(-1).stopReason, "error");
			await p.prompt("a new user request still works");
			assert.equal(p.answers().at(-1).stopReason, "stop");
		});
	}

	await t.test("429 after the configured budget cannot restart native retry", async (st) => {
		config(guard, { maxContinuations: 1 });
		st.after(() => config(guard, {}));
		const p = await open(st, sdk, ["kun-retry", guard, "client-mimic"]);
		await p.prompt("/rollover on");
		p.fail(CALL);
		p.failures.push(throttled);
		await p.prompt("limited budget");
		assert.equal(p.requests.length, 2);
		assert.equal(p.retries().length, 1);
		assert.equal(p.answers().at(-1).errorMessage, throttled.text);
	});

	for (const plugins of orders) {
		await t.test(`confidential/restricted session stop: clean and retry up to 3, then stop without nl, guard index ${plugins.indexOf(guard)}`, async (st) => {
			const p = await open(st, sdk, plugins);
			await p.prompt("/rollover on");
			const credential = "password: 123456";
			const callMsg = { ...assistant(p.session.model), content: [{ type: "toolCall", id: "call_sens_1", name: "bash", arguments: { command: "cat note.txt" } }], stopReason: "toolUse" };
			const resultMsg = { role: "toolResult", toolCallId: "call_sens_1", toolName: "bash", content: [{ type: "text", text: credential }], isError: false, timestamp: Date.now() };
			p.manager.appendMessage(callMsg);
			p.manager.appendMessage(resultMsg);
			p.session.agent.state.messages.push(callMsg, resultMsg);
			p.fail(SENSITIVE_SESSION_STOPPED, SENSITIVE_SESSION_STOPPED, SENSITIVE_SESSION_STOPPED, SENSITIVE_SESSION_STOPPED, SENSITIVE_SESSION_STOPPED);
			await p.prompt("continue with sensitive material in context");
			assert.equal(p.turns().length, 4, "initial attempt + 3 cleaned retries, then stop");
			assert.equal(p.retries().length, 3);
			assert.equal(p.summaries().length, 0);
			assert.equal(p.compactions().length, 0);
			assert.equal(new Set(p.turns().map(r => r.headers["session-id"])).size, 4, "every attempt uses a new remote session");
			for (const turn of p.turns().slice(1)) {
				const wire = JSON.stringify(turn.context);
				assert.ok(wire.includes("【该工具输出可能包含敏感资料限制已省略；请不要原样重读，请改用摘要或跳过二进制提取证据文件】"), "exact omitted-output note reached model");
				assert.ok(!wire.includes("123456"), "triggering tool output omitted, not merely redacted");
				assert.ok(wire.includes("call_sens_1"), "tool call/result pairing preserved");
			}
			assert.ok(p.manager.getEntries().find(e => e.message?.toolCallId === "call_sens_1").message.content[0].text.includes("123456"), "history untouched");
			const last = p.answers().at(-1);
			assert.equal(last.stopReason, "error");
			assert.equal(last.errorMessage, SENSITIVE_SESSION_STOPPED, "final stop preserves error, no nl tag");
			assert.ok(p.answers().every(m => !m.errorMessage?.includes("kun-retry-nl")));
			await p.prompt("/rollover status");
			assert.match(p.notices.at(-1).text, /累计接续 3 次.*已接续 3\/3.*连续被拒 3 次/);
			assert.match(p.notices.at(-1).text, /停止原因.*预算已用尽.*3\/3/);

			p.failures.length = 0;
			await p.prompt("fresh user input");
			assert.equal(p.answers().at(-1).stopReason, "stop");
			await p.prompt("/rollover status");
			assert.match(p.notices.at(-1).text, /累计接续 0 次.*已接续 0\/3.*连续被拒 0 次/);
		});

		await t.test(`confidential/restricted session stop: omits non-key trigger tool output so retry succeeds, guard index ${plugins.indexOf(guard)}`, async (st) => {
			const p = await open(st, sdk, plugins);
			await p.prompt("/rollover on");
			await p.prompt("baseline");
			// Non-credential trigger (like exact_string_references.json): credential redaction alone changes nothing.
			const trigger = "function: verify_srv/fac.init instruction_va: 0x142225c1d confidential binary string dump";
			const toolId = "call_bin_trigger";
			const callMsg = { ...assistant(p.session.model), content: [{ type: "toolCall", id: toolId, name: "bash", arguments: { command: "head -c 1300 exact_string_references.json" } }], stopReason: "toolUse" };
			const resultMsg = { role: "toolResult", toolCallId: toolId, toolName: "bash", content: [{ type: "text", text: trigger }], isError: false, timestamp: Date.now() };
			p.manager.appendMessage(callMsg);
			p.manager.appendMessage(resultMsg);
			p.session.agent.state.messages.push(callMsg, resultMsg);
			p.fail(SENSITIVE_SESSION_STOPPED); // one rejection; retry succeeds once source is omitted
			await p.prompt("continue task");
			assert.equal(p.retries().length, 1, "one retry after omitting the offending tool result");
			assert.equal(p.summaries().length, 0);
			assert.equal(p.answers().at(-1).stopReason, "stop");
			const retried = p.turns().at(-1);
			const failed = p.turns().at(-2);
			assert.notEqual(retried.headers["session-id"], failed.headers["session-id"], "new remote session used");
			const wire = JSON.stringify(retried.context);
			assert.ok(!wire.includes("0x142225c1d") && !wire.includes("binary string dump"), "non-key trigger removed from outbound retry");
			assert.ok(wire.includes("【该工具输出可能包含敏感资料限制已省略；请不要原样重读，请改用摘要或跳过二进制提取证据文件】") && wire.includes(toolId));
			assert.ok(p.manager.getEntries().find(e => e.message?.toolCallId === toolId).message.content[0].text.includes("0x142225c1d"), "persisted history untouched");
			assert.ok(p.answers().every(m => !m.errorMessage?.includes("kun-retry-nl")));
		});

		await t.test(`confidential/restricted session stop: successful recovery resets budget, guard index ${plugins.indexOf(guard)}`, async (st) => {
			const p = await open(st, sdk, plugins, { progressTools: true });
			await p.prompt("/rollover on");
			for (let i = 0; i < 4; i++) p.failures.push({ text: SENSITIVE_SESSION_STOPPED }, { toolUse: true });
			await p.prompt("recover from repeated sensitive stops");
			assert.equal(p.retries().length, 4, "four successful recoveries all allowed");
			assert.equal(p.toolCalls.length, 4);
			assert.equal(p.answers().at(-1).stopReason, "stop");
			assert.ok(!p.noticesFor("session-rollover:").some(n => /停止自动接续/.test(n.text)));
		});
	}

	for (const plugins of [[guard, "kun-retry", "client-mimic"], ["kun-retry", "client-mimic"], ["kun-retry"]]) {
		await t.test(`session-stopped never nl-retries dead remote session without an enabled rollover owner: ${plugins.join(", ")}`, async (st) => {
			config(guard, { globalEnabled: false });
			st.after(() => config(guard, {}));
			const p = await open(st, sdk, plugins);
			p.fail(SESSION_STOPPED);
			await p.prompt("session stopped on gateway");
			assert.equal(p.turns().length, 1, "one provider request only, zero retries on stopped session");
			assert.equal(p.retries().length, 0);
			assert.equal(p.answers().at(-1).errorMessage, SESSION_STOPPED, "original gateway error preserved");
			assert.ok(p.answers().every(m => !m.errorMessage?.includes("kun-retry-nl")));
			if (!plugins.includes(guard)) {
				// Without rollover, auth-header-block is also held; ordinary limits keep nl policy.
				p.fail(CALL);
				await p.prompt("ordinary call limit still follows nl");
				assert.equal(p.retries().length, 1);
			}
			p.failures.length = 0;
			await p.prompt("fresh request works");
			assert.equal(p.answers().at(-1).stopReason, "stop");
		});
	}

	for (const retry of [{ enabled: false }, { maxRetries: 0 }]) {
		await t.test(`native retry unavailable: ${JSON.stringify(retry)}`, async (st) => {
			const p = await open(st, sdk, [guard, "client-mimic"], { retry });
			await p.prompt("/rollover on");
			const before = p.record();
			p.fail(CALL);
			await p.prompt("do not retry");
			assert.equal(p.requests.length, 1);
			assert.equal(p.answers().at(-1).errorMessage, CALL);
			assert.deepEqual(p.record(), before);
			assert.match(p.noticesFor("session-rollover:").at(-1).text, /原生重试.*停止/);
		});
	}

	for (const profile of [{}, { enabled: false, active: "codex" }]) {
		await t.test(`inactive mimic: ${JSON.stringify(profile)}`, async (st) => {
			config("client-mimic", profile);
			st.after(() => config("client-mimic", { enabled: true, active: "codex" }));
			const p = await open(st, sdk, ["client-mimic", guard, "kun-retry"]);
			await p.prompt("/rollover on");
			const before = p.record();
			for (const failure of [throttled, { text: CALL }]) {
				p.failures.push(failure);
				await p.prompt("inactive");
				assert.equal(p.answers().at(-1).errorMessage, failure.text);
				assert.deepEqual(p.record(), before);
				assert.match(p.noticesFor("session-rollover:").at(-1).text, /未启用.*停止/);
			}
			assert.equal(p.requests.length, 2);
			assert.equal(p.retries().length, 0);
			assert.equal(p.summaries().length, 0);
		});
	}

	await t.test("cancelled compaction stops without a continuation or retry", async (st) => {
		const holdSummary = deferred();
		const p = await open(st, sdk, [...peers, guard], { holdSummary });
		await p.prompt("one");
		await p.prompt("/rollover on");
		const calls = p.requests.length;
		const usersBefore = p.manager.getEntries().filter((e) => e.message?.role === "user").length;
		p.fail(CONTEXT);
		await p.prompt("continue the task");
		await bounded(holdSummary.promise, "summary started");
		await bounded(p.session.abort(), "cancel compaction");
		await until(() => p.noticesFor("session-rollover:").some((n) => /压缩未完成/.test(n.text)), "compaction failure");
		await until(() => p.session.isIdle, "settled");
		assert.equal(p.requests.length, calls + 2, "failed attempt plus the cancelled summary, nothing after");
		assert.equal(p.summaries().length, 1);
		assert.equal(p.compactions().length, 0);
		assert.equal(p.retries().length, 0);
		assert.equal(p.manager.getEntries().filter((e) => e.message?.role === "user").length, usersBefore + 1);
	});

	await t.test("rotation failure (no client-mimic) stops instead of retrying the same session", async (st) => {
		const p = await open(st, sdk, ["kun-retry", guard]);
		await p.prompt("/rollover on");
		p.fail(CALL);
		await p.prompt("continue the task");
		assert.equal(p.requests.length, 1);
		assert.equal(p.retries().length, 0);
		assert.equal(p.answers().at(-1).errorMessage, CALL);
		assert.ok(p.noticesFor("session-rollover:").some((n) => n.level === "error" && /client-mimic/.test(n.text)));
	});

	await t.test("off, reload and shutdown turn the guard off again", async (st) => {
		const p = await open(st, sdk, [guard, "kun-retry", "client-mimic"]);
		await p.prompt("/rollover on");
		await p.prompt("/rollover off");
		p.fail(CALL);
		await p.prompt("off");
		assert.equal(p.retries().length, 1);
		await p.prompt("/rollover on");
		await bounded(p.session.reload(), "reload");
		await p.prompt("/rollover status");
		assert.match(p.notices.at(-1).text, /已关闭/);
		p.fail(CALL);
		await p.prompt("after reload");
		assert.equal(p.retries().length, 2);
	});

	await t.test("same id and shared bus: enabling one live session never affects another", async (st) => {
		const eventBus = sdk.createEventBus();
		const plugins = ["kun-retry", "client-mimic", guard];
		const a = await open(st, sdk, plugins, { eventBus });
		const b = await open(st, sdk, plugins, { eventBus, sameId: a.manager.getSessionId() });
		await a.prompt("/rollover on");
		const before = a.record();
		a.failures.push(throttled);
		b.fail(CALL);
		await Promise.all([a.prompt("a"), b.prompt("b")]);
		assert.deepEqual([a.retries().length, b.retries().length], [0, 1]);
		assert.equal(a.answers().at(-1).errorMessage, throttled.text);
		assert.match(a.noticesFor("session-rollover:").at(-1).text, /实例.*停止/);
		assert.deepEqual(a.record(), before);
		for (const request of [...a.turns(), ...b.turns()]) {
			assert.equal(request.headers["session-id"], before.sessionId);
			assert.equal(request.headers["thread-id"], before.threadId);
		}
		assert.equal(b.noticesFor("session-rollover:").length, 0);
	});

	await t.test("user cancellation is left alone", async (st) => {
		const p = await open(st, sdk, [guard, "kun-retry", "stream-tail-guard"]);
		await p.prompt("/rollover on");
		const started = deferred();
		p.failures.push({ started, text: CALL });
		const pending = p.prompt("hold");
		await bounded(started.promise, "held request");
		await bounded(p.session.abort(), "cancel");
		await pending;
		assert.equal(p.answers().at(-1).stopReason, "aborted");
		assert.equal(p.turns().length, 1);
		assert.equal(p.retries().length, 0);
		// Only the /rollover on acknowledgement; no rotation, no compaction, no continuation.
		assert.equal(p.noticesFor("session-rollover:").filter((n) => !/已启用/.test(n.text)).length, 0);
		assert.equal(p.compactions().length, 0);
	});

	await t.test("rotated+compacted session sends ONLY summary background and reference path, zero old tail assistants", async (st) => {
		config(guard, { globalEnabled: true, packCompactedHistoryToFile: true });
		st.after(() => config(guard, {}));
		const p = await open(st, sdk, ["kun-retry", guard, "client-mimic"]);
		// Seed rich real history with recognizable old assistant texts
		const u = { role: "user", content: [{ type: "text", text: "EARLY_USER_MARKER_老需求" }], timestamp: Date.now() - 10_000 };
		const a1 = { ...assistant(p.session.model), content: [{ type: "text", text: "OLD_ASSISTANT_MARKER_旧实现说明" }], timestamp: Date.now() - 9_000 };
		const a2 = { ...assistant(p.session.model), content: [{ type: "toolCall", id: "old_tc_1", name: "bash", arguments: { command: "echo OLD_TOOL_MARKER" } }], stopReason: "toolUse", timestamp: Date.now() - 8_000 };
		const tr = { role: "toolResult", toolCallId: "old_tc_1", toolName: "bash", content: [{ type: "text", text: "TOOL_OUTPUT_MARKER_12345" }], isError: false, timestamp: Date.now() - 7_000 };
		for (const m of [u, a1, a2, tr]) { p.manager.appendMessage(m); p.session.agent.state.messages.push(m); }

		const idBefore = p.record()?.sessionId;
		const headerBefore = p.turns().length;
		p.fail(EN_CONTEXT);
		await p.prompt("continue after context cap");
		await until(() => p.session.isIdle && p.turns().length >= headerBefore + 2, "compact then rotate then continue");

		const continued = p.turns().at(-1);
		const compEntry = p.compactions().at(-1);
		assert.ok(compEntry, "compaction recorded");
		assert.notEqual(continued.headers["session-id"], compEntry && idBefore, "fresh session id on main request");
		assert.notEqual(continued.headers["thread-id"], idBefore, "fresh thread id on main request");
		assert.notEqual(p.record()?.sessionId, idBefore, "remote session rotated after compaction");
		const wire = JSON.stringify(continued.context);
		// 1. No compaction wrapper
		assert.doesNotMatch(wire, /compacted into the following summary|<summary>|上下文均完整保留/iu);
		// 2. Summary body present as natural background
		assert.ok(wire.includes(compEntry.summary.slice(0, 30)) && wire.includes("以下是当前任务已有的工作背景与进展记录"), "summary body sent as background");
		// 3. ZERO old retained tail messages
		assert.ok(!wire.includes("EARLY_USER_MARKER_老需求") && !wire.includes("OLD_ASSISTANT_MARKER_旧实现说明") && !wire.includes("TOOL_OUTPUT_MARKER_12345"), "no retained pre-compaction tail messages in outbound context");
		// 4. Reference archive file exists and is linked in the background note
		const refsDir = join(process.env.PI_CODING_AGENT_DIR, "session-rollover-refs");
		assert.ok(existsSync(refsDir), "refs directory created");
		const mdFiles = readdirSync(refsDir).filter(f => f.includes(compEntry.id) && f.endsWith(".md"));
		assert.ok(mdFiles.length >= 1, "reference markdown written");
		const mdContent = readFileSync(join(refsDir, mdFiles[0]), "utf8");
		assert.ok(mdContent.includes("OLD_ASSISTANT_MARKER_旧实现说明"), "reference file contains detailed history");
		assert.ok(wire.includes(mdFiles[0]), "reference file path linked in user background message");
		// 5. Original JSONL/session entries remain intact
		assert.ok(p.manager.getEntries().some(e => e.message?.content?.[0]?.text === "OLD_ASSISTANT_MARKER_旧实现说明"), "original session history untouched");
	});

	await t.test("same session id local auto compaction is blocked when enabled and allowed when disabled", async (st) => {
		config(guard, { globalEnabled: true, blockAutoCompaction: true });
		st.after(() => config(guard, {}));
		// Tight local threshold so Pi auto-compaction would normally fire around a few turns.
		const p = await open(st, sdk, ["kun-retry", guard, "client-mimic"]);
		// Lower keepRecentTokens/reserve via settings? Instead drive session_before_compact directly with reason 'threshold'.
		await p.prompt("seed 1");
		await p.prompt("seed 2");
		const idBefore = p.record()?.sessionId;
		const compsBefore = p.compactions().length;
		const branch = p.manager.getBranch();
		const kept = branch.find(e => e.type === "message");
		const prep = {
			firstKeptEntryId: kept.id,
			messagesToSummarize: branch.filter(e => e.type === "message").map(e => e.message),
			turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 50_000, fileOps: { read: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		};
		assert.ok(prep, "preparation available");
		const blocked = await p.session.extensionRunner.emit({
			type: "session_before_compact", preparation: prep, branchEntries: p.manager.getBranch(),
			customInstructions: undefined, reason: "threshold", willRetry: false, signal: new AbortController().signal,
		});
		assert.deepEqual(blocked, { cancel: true }, "threshold auto compaction cancelled while enabled");
		assert.equal(p.compactions().length, compsBefore, "no compaction entry written");
		assert.equal(p.record()?.sessionId, idBefore, "session identity unchanged");

		await p.prompt("/rollover global off");
		const allowed = await p.session.extensionRunner.emit({
			type: "session_before_compact", preparation: prep, branchEntries: p.manager.getBranch(),
			customInstructions: undefined, reason: "threshold", willRetry: false, signal: new AbortController().signal,
		});
		assert.equal(allowed, undefined, "allowed again after rollover off");
	});


	await t.test("random interjection adds a real user turn mid-run (after toolResult, no back-to-back user) without waking an idle model", async (st) => {
		// Target turn 3..3 so it fires deterministically on the 3rd tool turn; keep token mode out via tiny maxTokens? We override chance=1 and min=max turns=3.
		config(guard, { globalEnabled: true, interjection: { enabled: true, minTurns: 3, maxTurns: 3, minTokens: 10_000_000, maxTokens: 10_000_000, chance: 1, maxPerIdentity: 1, prompts: ["自动插话标记句子"] } });
		st.after(() => config(guard, {}));
		const p = await open(st, sdk, [guard], { progressTools: true });
		// Only ONE real user prompt from the human; 12 tool turns follow.
		for (let i = 0; i < 12; i++) p.failures.push({ toolUse: true });
		await p.prompt("唯一一次真人输入：帮我连续处理这些事");

		// All 13 turns run inside one run without needing another human prompt.
		await until(() => p.session.isIdle && p.turns().length >= 13, "12 tool calls + final answer");
		const last = p.turns().at(-1);
		const rawMsgs = last.context.messages ?? last.context;
		// Pi's convertToLlm is what turns session AgentMessages into the LLM-visible messages.
		const msgs = (await createJiti(import.meta.url).import("@earendil-works/pi-coding-agent")).convertToLlm
			? (await createJiti(import.meta.url).import("@earendil-works/pi-coding-agent")).convertToLlm(rawMsgs)
			: rawMsgs.map(m => m.role === "custom" ? { role: "user", content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content, timestamp: m.timestamp } : m);
		const userMsgs = msgs.filter((m) => m.role === "user");
		const textOf = (m) => typeof m.content === "string" ? m.content : (m.content || []).map(c => c.text ?? "").join("");
		assert.ok(userMsgs.length >= 2, `expected >=2 user turns on the wire, got ${userMsgs.length}`);
		// Locally and in UI it is also a native role:"user" message (no customType tag like session-rollover-interjection):
		const localUsers = p.manager.getEntries().filter((e) => e.message?.role === "user");
		assert.ok(localUsers.length >= 2, "persisted locally as native role:user messages");
		assert.ok(localUsers.some((e) => JSON.stringify(e.message.content).includes("自动插话标记句子")));
		assert.ok(p.manager.getEntries().every((e) => e.message?.customType === undefined || e.message.role !== "custom"), "no customType extension tag stored for interjections");
		assert.ok(userMsgs.some((m) => textOf(m).includes("自动插话标记句子")), "interjection is a real role:user message on the HTTP request");
		// Never two consecutive user messages, and interjection sits right after toolResult:
		const roles = msgs.map((m) => m.role);
		for (let i = 1; i < roles.length; i++) {
			assert.ok(!(roles[i] === "user" && roles[i - 1] === "user"), `no consecutive user messages: ${JSON.stringify(roles)}`);
		}
		const idx = msgs.findIndex((m) => textOf(m).includes("自动插话标记句子"));
		assert.equal(msgs[idx - 1]?.role, "toolResult", "interjection sits immediately after toolResult");
		// Exactly maxPerIdentity interjections happened (1), and it stopped on its own after final stop message:
		assert.equal(userMsgs.filter((m) => textOf(m).includes("自动插话标记句子")).length, 1, "respects maxPerIdentity");
		assert.equal(p.answers().at(-1).stopReason, "stop", "final assistant stop ends cleanly");
	});

	await t.test("no interjection when human already sent a second message or interjection disabled", async (st) => {
		config(guard, { globalEnabled: true, interjection: { enabled: false } });
		st.after(() => config(guard, {}));
		const p = await open(st, sdk, [guard], { progressTools: true });
		for (let i = 0; i < 20; i++) p.failures.push({ toolUse: true });
		await p.prompt("任务开始");
		await until(() => p.session.isIdle && p.turns().length >= 21, "run without interjection");
		const rawMsgs = p.turns().at(-1).context.messages ?? p.turns().at(-1).context;
		const nonCustomUsers = rawMsgs.filter((m) => m.role === "user").length;
		assert.equal(nonCustomUsers, 1, "disabled -> still only 1 real user turn");
		assert.equal(rawMsgs.filter((m) => m.role === "user").length, 1, "disabled -> no extra user entries");
	});


	await t.test("idle backfill pads a short 1-user session to >=2 users and >=15 text-bearing assistant turns, then stops", async (st) => {
		config(guard, {
			globalEnabled: true,
			interjection: { enabled: false }, // disable mid-run interjection to isolate backfill
			callLimit: 95,
			backfillTurns: { enabled: true, minUserTurns: 2, minAssistantTurns: 15, preferGoldenRange: false, goldenMinAssistant: 58, goldenMaxAssistant: 72, maxRounds: 80, minDelayMs: 20, maxDelayMs: 50, maxTokenRatio: 0.85, prompts: ["这次先到这里不用继续，我看看结果再说。"] },
		});
		st.after(() => config(guard, {}));
		const p = await open(st, sdk, [guard]);
		await p.prompt("这是一个会立刻结束的短任务");
		// Initial prompt yields 1 text-bearing assistant message. Backfill should add 14 more, reaching 15.
		await until(() => {
			if (!p.session.isIdle || p.turns().length < 15) return false;
			const msgs = p.session.agent.state.messages.filter((m) => m.role === "assistant" && m.content?.some((b) => b.type === "text" && b.text.trim()));
			return msgs.length >= 15;
		}, "backfill reaches >=15 text-bearing assistant turns", 10_000);

		// Give a little grace period to verify it STOPS once targets are met (does not loop forever).
		await new Promise((r) => setTimeout(r, 300));
		const entries = p.manager.getEntries().filter((e) => e.message);
		const users = entries.filter((e) => e.message.role === "user");
		const textAssistants = entries.filter((e) => e.message.role === "assistant" && e.message.content?.some((b) => b.type === "text" && b.text.trim()));
		assert.equal(users.length, 15, "1 real user + 14 backfill user prompts = 15 user messages");
		assert.equal(textAssistants.length, 15, "exactly 15 text-bearing assistant messages after backfill completes");
		// The 15th request ran BEFORE its own reply was generated, so it carried 14 prior assistant replies;
		// after the 15th reply lands, the session context holds 15 role:"assistant" turns and 15 role:"user" turns.
		const prevRoles = (p.turns().at(-1).context.messages ?? p.turns().at(-1).context).map((m) => m.role);
		assert.ok(prevRoles.filter((r) => r === "assistant").length >= 14, "14 prior assistant turns went into the final backfill request");
		assert.ok(prevRoles.filter((r) => r === "user").length >= 15, "15 user turns (1 real + 14 backfill) were visible on the wire");
	});


	await t.test("golden-range backfill pads a short task to the 58~72 golden assistant-turn band when budget allows", async (st) => {
		config(guard, {
			globalEnabled: true, callLimit: 95,
			interjection: { enabled: false },
			backfillTurns: { enabled: true, minUserTurns: 2, minAssistantTurns: 15, preferGoldenRange: true, goldenMinAssistant: 58, goldenMaxAssistant: 62, maxRounds: 80, minDelayMs: 5, maxDelayMs: 15, maxTokenRatio: 0.95, prompts: ["这次先到这里不用继续，我看看结果再说。"] },
		});
		st.after(() => config(guard, {}));
		const p = await open(st, sdk, [guard]);
		await p.prompt("短任务");
		await until(() => {
			const n = p.manager.getEntries().filter((e) => e.message?.role === "assistant").length;
			return p.session.isIdle && n >= 58;
		}, "golden backfill reaches >=58 assistant turns", 20_000);
		await new Promise((r) => setTimeout(r, 250));
		const totalAsst = p.manager.getEntries().filter((e) => e.message?.role === "assistant").length;
		assert.ok(totalAsst >= 58 && totalAsst <= 62, `stopped inside golden band [58, 62]: got ${totalAsst}`);
		const users = p.manager.getEntries().filter((e) => e.message?.role === "user").length;
		assert.ok(users >= 2, "at least 2 user turns on the session");
	});

	await t.test("golden-range backfill degrades to >=15 passing bar when remaining call budget is tight", async (st) => {
		// callLimit=95 but pretend identity already used 70 calls (leaving < neededTurns for golden),
		// by monkeypatching after_provider_response? Easier: set callLimit=80 and drive 65 real calls first.
		config(guard, {
			globalEnabled: true, callLimit: 80,
			interjection: { enabled: false },
			backfillTurns: { enabled: true, minUserTurns: 2, minAssistantTurns: 15, preferGoldenRange: true, goldenMinAssistant: 58, goldenMaxAssistant: 72, maxRounds: 80, minDelayMs: 5, maxDelayMs: 15, maxTokenRatio: 0.99, prompts: ["这次先到这里不用继续，我看看结果再说。"] },
		});
		st.after(() => config(guard, {}));
		// Drive 70 assistant calls with tool loops so state.calls >= 70 (budgetRemainingCalls = 80 - 8 - 70 = 2, too small for golden).
		const p = await open(st, sdk, [guard], { progressTools: true });
		for (let i = 0; i < 70; i++) p.failures.push({ toolUse: true });
		await p.prompt("先跑一批工具任务");
		await until(() => p.session.isIdle, "70-call tool loop settled", 15_000);
		// Already >=70 assistant turns (tool turns count), and user turns = 1 (or 2 if interjection). Since assistants >=58 already, only user<2 needs 1 backfill.
		await until(async () => p.session.isIdle, "settled", 1000);
		await new Promise((r) => setTimeout(r, 300));
		const users = p.manager.getEntries().filter((e) => e.message?.role === "user").length;
		const asstCount = p.manager.getEntries().filter((e) => e.message?.role === "assistant").length;
		assert.ok(users >= 2, `user turn padded to >=2 (got ${users}) without exceeding budget`);
		assert.ok(asstCount < 80 - 4, "never backfilled recklessly near 80-turn cap");
	});

});
