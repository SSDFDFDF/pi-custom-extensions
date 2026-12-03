import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	fauxProvider, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore,
} from "@earendil-works/pi-ai";

async function fixture(t, seconds, { slowSettle = false } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-sleep-test-"));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const faux = fauxProvider({ provider: "sleep-test", tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("sleep", { seconds, message: "检查构建结果" }, { id: "sleep-1" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("awake"),
	]);
	const settingsManager = SettingsManager.inMemory({
		packages: [], extensions: [], skills: [], defaultProjectTrust: "never",
		cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false },
	});
	const loader = new DefaultResourceLoader({
		cwd: dir, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		systemPrompt: "Offline sleep integration test.",
		additionalExtensionPaths: [new URL("../index.ts", import.meta.url).pathname],
		extensionFactories: slowSettle ? [(pi) => {
			pi.on("turn_end", async (event) => {
				if (event.toolResults.length) await new Promise((resolve) => setTimeout(resolve, 80));
			});
		}] : [],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd: dir, agentDir, modelRuntime: runtime, model: faux.getModel(), thinkingLevel: "off",
		settingsManager, sessionManager: SessionManager.inMemory(dir), resourceLoader: loader, tools: ["sleep"],
	});
	const errors = [];
	const events = [];
	session.subscribe((event) => events.push(event));
	await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error) });
	t.after(async () => {
		await session.abort();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		await runtime.settleCredentialWrites();
		rmSync(dir, { recursive: true, force: true });
		assert.deepEqual(errors, [], "extension errors must not be swallowed");
	});
	return { session, faux, events };
}

function waitForSettledCount(session, events, count) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { unsubscribe(); reject(new Error(`Timed out waiting for ${count} settled events`)); }, 3_000);
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "agent_settled" || events.filter((event) => event.type === "agent_settled").length < count) return;
			clearTimeout(timer);
			unsubscribe();
			resolve();
		});
	});
}

test("real Pi loads sleep, ends the run, and starts a second model run at the deadline", { timeout: 10_000 }, async (t) => {
	const { session, faux, events } = await fixture(t, 0.15);
	assert.deepEqual(session.getActiveToolNames(), ["sleep"]);
	const awakened = waitForSettledCount(session, events, 2);
	await session.prompt("Sleep then check the build");
	assert.equal(faux.state.callCount, 1, "no model continuation during sleep");
	assert.equal(session.isIdle, true);
	assert.equal(events.filter((event) => event.type === "agent_settled").length, 1);
	assert.ok(events.some((event) => event.type === "tool_execution_end" && event.result.terminate === true && !event.isError));
	await awakened;
	assert.equal(faux.state.callCount, 2);
	assert.equal(session.getLastAssistantText(), "awake");
	const wakes = session.messages.filter((message) => message.role === "custom" && message.customType === "sleep-wake");
	assert.equal(wakes.length, 1);
	assert.match(wakes[0].content, /检查构建结果/);
	assert.ok(wakes[0].details.wokeAt >= wakes[0].details.wakeAt);
	assert.ok(events.filter((event) => event.type === "agent_settled").every((event) => !event.aborted));
});

test("a timer expiring before settlement still wakes once through the real runner", { timeout: 10_000 }, async (t) => {
	const { session, faux, events } = await fixture(t, 0.001, { slowSettle: true });
	const awakened = waitForSettledCount(session, events, 2);
	await session.prompt("Sleep briefly");
	await awakened;
	assert.equal(faux.state.callCount, 2);
	assert.equal(session.messages.filter((message) => message.customType === "sleep-wake").length, 1);
	const firstSettled = events.findIndex((event) => event.type === "agent_settled");
	const wakeStart = events.findIndex((event) => event.type === "message_start" && event.message.customType === "sleep-wake");
	assert.ok(firstSettled >= 0 && wakeStart > firstSettled, "wake starts only after the original run settles");
});

test("real /sleep cancel prevents the scheduled model run", { timeout: 10_000 }, async (t) => {
	const { session, faux } = await fixture(t, 0.05);
	await session.prompt("Sleep");
	await session.prompt("/sleep cancel");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(faux.state.callCount, 1);
	assert.equal(session.messages.filter((message) => message.customType === "sleep-wake").length, 0);
});
