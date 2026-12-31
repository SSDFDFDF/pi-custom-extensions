import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assistant, bounded, model, offlineSdk, PROVIDER } from "../../stream-tail-guard/test/_runtime.mjs";
import { EN_CONTEXT } from "./_errors.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

async function untilIdle(session, predicate) {
	const deadline = Date.now() + 4_000;
	while (!session.isIdle || !predicate()) {
		assert.ok(Date.now() < deadline, "compaction continuation finished before timeout");
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

// Real extension loader, event bus, compaction implementation and session projection.
// Only model output is synthetic; offlineSdk rejects every external network attempt.
async function open(t, sdk, plugins) {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const config = (name, value) => writeFileSync(join(agentDir, `${name}.config.json`), JSON.stringify(value));
	config("session-rollover", { globalEnabled: true, interjection: { enabled: false } });
	config("client-mimic", { enabled: true, active: "codex" });
	config("compact-model", {
		enabled: true, provider: PROVIDER, model: "chat", followClientMimic: false, fallbackToDefault: false,
	});
	const manager = sdk.SessionManager.inMemory(process.env.HOME);
	const requests = [], summaries = [], errors = [], notices = [];
	let failNext = false, failSummary = false;
	const stream = (requestModel, context, options = {}) => {
		const summary = options.cacheRetention === "none";
		const failed = summary ? failSummary : failNext;
		if (!summary) failNext = false;
		const request = { context, headers: options.headers };
		(summary ? summaries : requests).push(request);
		const result = sdk.compat.createAssistantMessageEventStream();
		queueMicrotask(async () => {
			try {
				await options.onResponse?.({ status: failed ? 400 : 200, headers: {} }, requestModel);
				if (failed) {
					const error = { ...assistant(requestModel, "error"), content: [], errorMessage: summary ? "offline summary failed" : EN_CONTEXT };
					result.push({ type: "error", reason: "error", error });
				} else {
					const message = { ...assistant(requestModel), timestamp: Date.now(), content: [{ type: "text", text: summary ? "OFFLINE_CHECKPOINT" : "LATEST_TASK_STATE" }] };
					result.push({ type: "start", partial: message });
					result.push({ type: "done", reason: "stop", message });
				}
			} catch (error) {
				errors.push(error);
				result.push({ type: "error", reason: "aborted", error: assistant(requestModel, "aborted") });
			} finally { result.end(); }
		});
		return result;
	};
	const previousApi = sdk.compat.getApiProvider("openai-responses");
	sdk.compat.registerApiProvider({ api: "openai-responses", stream, streamSimple: stream });
	t.after(() => sdk.compat.registerApiProvider(previousApi));
	const runtime = await sdk.runtime(t);
	runtime.registerProvider(PROVIDER, {
		api: "openai-responses", baseUrl: model().baseUrl, apiKey: "offline-test",
		models: [{ ...model("openai-responses"), provider: PROVIDER }], streamSimple: stream,
	});
	await runtime.refresh({ allowNetwork: false });
	const settingsManager = sdk.SettingsManager.inMemory({
		packages: [], extensions: [], skills: [], defaultProjectTrust: "never", cacheWarming: "off",
		compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 64 },
		retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
	});
	const loader = new sdk.DefaultResourceLoader({
		cwd: process.env.HOME, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		systemPrompt: "Offline compaction handoff test.",
		additionalExtensionPaths: [...plugins, "client-mimic"].map(name => join(root, name, "index.ts")),
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	assert.deepEqual(loader.getExtensions().extensions.map(e => basename(dirname(e.path))), [...plugins, "client-mimic"]);
	const { session } = await sdk.createAgentSession({
		cwd: process.env.HOME, agentDir, modelRuntime: runtime, model: runtime.getModel(PROVIDER, "chat"),
		thinkingLevel: "off", settingsManager, sessionManager: manager, resourceLoader: loader, noTools: "all",
	});
	t.after(async () => {
		try {
			await bounded(session.abort(), "handoff teardown");
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally { session.dispose(); }
		assert.deepEqual(errors, [], "no swallowed extension or transport errors");
	});
	await session.bindExtensions({
		mode: "tui", onError: error => errors.push(error),
		uiContext: { setStatus() {}, notify: text => notices.push(text) },
	});
	return {
		session, manager, requests, summaries, notices, config,
		fail: () => { failNext = true; },
		failSummary: value => { failSummary = value; },
		prompt: text => bounded(session.prompt(text), "handoff prompt"),
		compactions: () => manager.getEntries().filter(e => e.type === "compaction"),
		identity: () => JSON.parse(readFileSync(join(agentDir, "client-mimic.sessions.json"), "utf8")).byPiSession[manager.getSessionId()].sessionId,
	};
}

test("real compact-model / rollover handoff is independent of extension order", async t => {
	const sdk = await offlineSdk(t, import.meta.resolve("@earendil-works/pi-coding-agent"));
	for (const plugins of [["compact-model", "session-rollover"], ["session-rollover", "compact-model"]]) {
		await t.test(plugins.join(" → "), async st => {
			const p = await open(st, sdk, plugins);
			await p.prompt(`OLDER_CONTEXT ${"old detail ".repeat(800)}`);
			await p.prompt("RECENT_USER_DETAIL");
			const oldIdentity = p.identity();
			p.fail();
			await p.prompt("NEXT_STEP_DETAIL");
			await untilIdle(p.session, () => p.compactions().length === 1 && p.requests.length === 4);
			const checkpoint = p.compactions()[0];
			assert.match(checkpoint.firstKeptEntryId, /^rollover-summary-only-/);
			assert.equal(checkpoint.fromHook, true, "real compact-model supplied the checkpoint");
			assert.equal(p.summaries.length, 1, "one full summary, not split-turn summaries");
			const prompt = JSON.stringify(p.summaries[0].context);
			for (const marker of ["OLDER_CONTEXT", "LATEST_TASK_STATE", "RECENT_USER_DETAIL", "NEXT_STEP_DETAIL"]) {
				assert.ok(prompt.includes(marker), `summary includes the formerly retained tail: ${marker}`);
			}
			assert.notEqual(p.identity(), oldIdentity);
			const continued = p.requests.at(-1).context.messages.filter(m => m.role !== "system");
			assert.deepEqual(continued.map(m => m.role), ["user"], "no old assistant tail or internal trigger on the wire");
			assert.ok(JSON.stringify(continued).includes("OFFLINE_CHECKPOINT"));
		});
		await t.test(`ordinary manual compaction keeps its tail: ${plugins.join(" → ")}`, async st => {
			const p = await open(st, sdk, plugins);
			await p.prompt(`OLDER_CONTEXT ${"old detail ".repeat(800)}`);
			await p.prompt("RECENT_USER_DETAIL");
			const oldIdentity = p.identity();
			await p.session.compact();
			assert.doesNotMatch(p.compactions()[0].firstKeptEntryId, /^rollover-summary-only-/);
			assert.ok(p.manager.buildSessionContext().messages.some(m => m.role === "assistant"));
			assert.equal(p.identity(), oldIdentity);
		});
		await t.test(`automatic compaction is cancelled before calling the summarizer: ${plugins.join(" → ")}`, async st => {
			const p = await open(st, sdk, plugins);
			await p.prompt("ORIGINAL_TASK");
			const event = {
				type: "session_before_compact", reason: "threshold", willRetry: false,
				preparation: {}, branchEntries: p.manager.getBranch(), signal: new AbortController().signal,
			};
			assert.deepEqual(await p.session.extensionRunner.emit(event), { cancel: true });
			assert.equal(p.summaries.length, 0, "do not generate a summary that will be discarded");
		});
		await t.test(`disabled compact-model falls back to native summary-only compaction: ${plugins.join(" → ")}`, async st => {
			const p = await open(st, sdk, plugins);
			p.config("compact-model", { enabled: false });
			await p.prompt(`OLDER_CONTEXT ${"old detail ".repeat(800)}`);
			await p.prompt("RECENT_USER_DETAIL");
			p.fail();
			await p.prompt("NEXT_STEP_DETAIL");
			await untilIdle(p.session, () => p.compactions().length === 1 && p.requests.length === 4);
			assert.equal(p.compactions()[0].fromHook, false);
			assert.match(p.compactions()[0].firstKeptEntryId, /^rollover-summary-only-/);
			assert.equal(p.summaries.length, 1);
			assert.ok(JSON.stringify(p.summaries[0].context).includes("NEXT_STEP_DETAIL"));
		});
		await t.test(`unavailable summary model falls back without losing the handoff: ${plugins.join(" → ")}`, async st => {
			const p = await open(st, sdk, plugins);
			p.config("compact-model", {
				enabled: true, provider: PROVIDER, model: "missing-model", fallbackToDefault: true,
			});
			await p.prompt(`OLDER_CONTEXT ${"old detail ".repeat(800)}`);
			await p.prompt("RECENT_USER_DETAIL");
			p.fail();
			await p.prompt("NEXT_STEP_DETAIL");
			await untilIdle(p.session, () => p.compactions().length === 1 && p.requests.length === 4);
			assert.equal(p.compactions()[0].fromHook, false);
			assert.match(p.compactions()[0].firstKeptEntryId, /^rollover-summary-only-/);
			assert.equal(p.summaries.length, 1);
			assert.ok(JSON.stringify(p.summaries[0].context).includes("NEXT_STEP_DETAIL"));
		});
		await t.test(`failed summary does not rotate or contaminate the next compact: ${plugins.join(" → ")}`, async st => {
			const p = await open(st, sdk, plugins);
			await p.prompt(`OLDER_CONTEXT ${"old detail ".repeat(800)}`);
			await p.prompt("RECENT_USER_DETAIL");
			const oldIdentity = p.identity();
			p.failSummary(true);
			p.fail();
			await p.prompt("NEXT_STEP_DETAIL");
			await untilIdle(p.session, () => p.notices.some(text => text.includes("压缩未完成")));
			assert.equal(p.compactions().length, 0);
			assert.equal(p.requests.length, 3, "no continuation after failure");
			assert.equal(p.identity(), oldIdentity);
			p.failSummary(false);
			await p.session.compact();
			assert.doesNotMatch(p.compactions()[0].firstKeptEntryId, /^rollover-summary-only-/);
		});
	}
});
