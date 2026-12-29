/** User commands are independent of the model tool protocol. */
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { saveConfig } from "./config.ts";
import type { BteStore } from "./store.ts";
import {
	type BteConfig,
	formatBoardDoc,
	getActiveBoard,
} from "./types.ts";
import { formatBoardOverview, formatStatusText, formatUiTaskList } from "./ui.ts";

const targetArgs = "[--all | --board <id> | --standalone]";
const commands = {
	status: ["", "Show the current board and tasks (default)"],
	show: ["", "Alias for status"],
	list: [targetArgs, "List tasks without switching boards"],
	boards: ["", "List boards"],
	switch: ["<id|standalone>", "Change the active scope"],
	new: ["<title>", "Create and activate a board"],
	doc: ["", "Read the active board document"],
	clear: [`${targetArgs} [--doc]`, "Clear tasks, optionally also documents; --all requires confirmation"],
	config: ["[key=value]", "Show or set showWidget or injectContext"],
	help: ["", "Show this help"],
} as const;
type Command = keyof typeof commands;
const names = Object.keys(commands) as Command[];

function usage(name: Command): string {
	return `/bte ${name} ${commands[name][0]}`.trimEnd();
}

function completions(prefix: string, store: BteStore) {
	const query = prefix.trimStart().toLowerCase();
	const items: { value: string; label: string; description: string }[] = names.map((name) => ({
		value: name, label: name, description: commands[name][1],
	}));
	const add = (value: string, description: string) => items.push({ value, label: value, description });
	if (query.includes(" ")) {
		const boards = store.listBoards();
		add("switch standalone", "Use unassigned tasks");
		for (const board of boards) add(`switch ${board.id}`, board.title);
		for (const key of ["showWidget", "injectContext"]) {
			for (const value of [true, false]) add(`config ${key}=${value}`, `Set ${key}`);
		}
		add("clear --doc", "Clear tasks and the active board document");
		const targets = [
			["--all", "Every board and standalone tasks"],
			["--standalone", "Unassigned tasks"],
			...boards.map((b) => [`--board ${b.id}`, b.title]),
		];
		for (const [flag, description] of targets) {
			add(`list ${flag}`, description);
			add(`clear ${flag}`, description);
			if (flag !== "--standalone") {
				add(`clear ${flag} --doc`, `${description} (including documents)`);
				if (query.startsWith("clear --doc ")) add(`clear --doc ${flag}`, description);
			}
		}
	}
	const matches = items.filter((item) => item.value.toLowerCase().startsWith(query));
	return matches.length ? matches : null;
}

/** Parse the entire argument list before resolving a destructive operation. */
function parseTarget(name: "list" | "clear", args: string[]) {
	let scope: string | undefined;
	let boardId: string | undefined;
	let clearDoc = false;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (flag === "--doc" && name === "clear" && !clearDoc) {
			clearDoc = true;
		} else if (!scope && (flag === "--all" || flag === "--standalone")) {
			scope = flag.slice(2);
		} else if (!scope && flag === "--board" && /^b\d+$/.test(args[i + 1])) {
			scope = "board";
			boardId = args[++i];
		} else {
			return undefined;
		}
	}
	return { scope, boardId, clearDoc };
}

export function registerCommands(
	pi: ExtensionAPI,
	store: BteStore,
	config: BteConfig,
	paint: (ctx: ExtensionContext) => void,
): void {
	pi.registerCommand("bte", {
		description: `Board and task commands: ${names.join(" | ")}`,
		getArgumentCompletions: (prefix) => completions(prefix, store),
		async handler(args, ctx) {
			const text = args.trim();
			const [raw, ...rest] = text.split(/\s+/);
			const name = names.find((n) => n === (raw.toLowerCase() || "status"));
			const info = (message: string) => ctx.ui.notify(message, "info");
			const error = (message: string) => ctx.ui.notify(message, "error");
			if (!name) return error(`Unknown command: ${raw}. See /bte help.`);
			const invalid = () => error(`Usage: ${usage(name)}`);
			if (!commands[name][0] && rest.length) return invalid();

			switch (name) {
				case "help": return info(names.map((n) => `${usage(n)} — ${commands[n][1]}`).join("\n"));
				case "status":
				case "show": return info(formatStatusText(store.getState(), ctx.ui.theme));
				case "boards": return info(formatBoardOverview(store.getState()));
				case "doc": return info(formatBoardDoc(getActiveBoard(store.getState())));
				case "new": {
					const title = text.slice(raw.length).trim();
					if (!title || title.startsWith("--")) return invalid();
					const result = store.createBoard({ title });
					if (!result.ok) return error(result.error);
					info(`Active: ${result.board.id} ${result.board.title}`);
					break;
				}
				case "switch": {
					if (rest.length !== 1) return invalid();
					const result = store.switchBoard(rest[0] === "standalone" ? null : rest[0]);
					if (!result.ok) return error(result.error);
					info(`Active: ${rest[0]}`);
					break;
				}
				case "list":
				case "clear": {
					const options = parseTarget(name, rest);
					if (!options) return invalid();
					const target = store.resolveScope(options.scope, options.boardId);
					if (!target.ok) return error(target.error);
					const { scope, label } = target;
					if (name === "list") {
						return info(formatUiTaskList(store.listTasks(scope), { includeBoard: scope === "*", theme: ctx.ui.theme }));
					}
					const { clearDoc } = options;
					if (clearDoc && scope === null) return error("Standalone tasks have no document. Omit --doc.");
					if (scope === "*") {
						if (!ctx.hasUI) return error("Clearing all scopes requires interactive confirmation.");
						const state = store.getState();
						const docs = clearDoc ? ` and ${state.boards.filter((b) => b.doc).length} document(s)` : "";
						const confirmed = await ctx.ui.confirm("Clear all scopes?",
							`Delete ${state.tasks.length} task(s)${docs} across all boards and standalone?`);
						if (!confirmed) return info("Clear cancelled.");
						if (!isDeepStrictEqual(state, store.getState())) {
							return error("Tasks or boards changed during confirmation. Review them and retry.");
						}
					}
					const result = store.clearTasks({ scope, clearDoc });
					if (!result.ok) return error(result.error);
					info(`Cleared ${result.removed} task(s)${clearDoc ? " and documents" : ""} in ${label}.`);
					break;
				}
				case "config": {
					if (!rest.length) return info(JSON.stringify(config, null, 2));
					const match = /^(showWidget|injectContext)=(true|false|1|0|yes|no)$/.exec(rest.join(" "));
					if (!match) return error("Usage: /bte config <showWidget|injectContext>=<true|false>");
					const [, key, rawValue] = match;
					const next = { ...config, [key]: ["true", "1", "yes"].includes(rawValue) };
					saveConfig(next);
					Object.assign(config, next);
					info(`Saved ${key}`);
					break;
				}
			}
			paint(ctx);
		},
	});
}
