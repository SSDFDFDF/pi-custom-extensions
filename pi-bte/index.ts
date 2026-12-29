/** pi-bte — structured board/task tools for Pi. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { registerCommands } from "./commands.ts";
import { renderAgentContext } from "./agent-context.ts";
import { BteStore } from "./store.ts";
import { ensureToolAccess, registerTools } from "./tools.ts";
import { refreshUi } from "./ui.ts";

export default function piBte(pi: ExtensionAPI): void {
	const store = new BteStore();
	store.setPersist((customType, data) => pi.appendEntry(customType, data));

	const config = loadConfig();
	let lastUiCtx: ExtensionContext | undefined;

	const paint = (ctx?: ExtensionContext) => {
		const current = ctx ?? lastUiCtx;
		if (!current) return;
		lastUiCtx = current;
		refreshUi(current, store.getState(), config);
	};

	registerTools(pi, store, () => paint());
	registerCommands(pi, store, config, paint);

	pi.on("before_agent_start", (event) => {
		if (!config.injectContext) return;
		const content = renderAgentContext(store.getState());
		if (!content) return;
		// Keep Pi's section diffs unless a previous extension already forced a full prompt.
		const options = event.systemPromptOptions;
		if (options?.sections && options.forceSystemPrompt === undefined) {
			options.sections.task_board = content;
			return;
		}
		return { systemPrompt: `${event.systemPrompt}\n\n[TASK BOARD]\n${content}` };
	});

	const restore = (ctx: ExtensionContext) => {
		ensureToolAccess(pi);
		store.reconstructFromSession(ctx);
		paint(ctx);
	};
	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));

	pi.on("session_shutdown", async (_event, ctx) => {
		ctx.ui.setStatus("bte", undefined);
		ctx.ui.setWidget("bte", undefined);
		lastUiCtx = undefined;
		store.resetRuntimeCaches();
	});
}
