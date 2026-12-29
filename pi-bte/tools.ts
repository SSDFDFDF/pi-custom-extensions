/** Pi adapter: tools share validation, snapshotting, and display, not an action union. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import type { BteStore } from "./store.ts";
import * as schemas from "./tool-schemas.ts";
import { formatUiTaskList, formatUpdateSummary } from "./ui.ts";
import {
	type BoardDetails,
	type Task,
	TASK_TOOLS,
	formatBoardDoc,
	formatBoardList,
	formatTaskList,
	getActiveBoard,
	getBoard,
	parseBoardRef,
} from "./types.ts";

type ToolName = keyof typeof TASK_TOOLS | "board" | "board_doc";
const onDemand = new Set<ToolName>(["get_tasks", "clear_tasks", "board", "board_doc"]);
const namespace = { name: "bte", description: "Task details, clearing, boards and notes" };

/** Pi registers its discovery tools inactive by default. Never enable them on the user's behalf. */
export function ensureToolAccess(pi: ExtensionAPI): void {
	const active = pi.getActiveTools();
	const registered = pi.getAllTools();
	const hasDiscovery = registered.some((tool) =>
		(tool.name === "codemode" || tool.name === "tool_search") && active.includes(tool.name) &&
		("reachesTools" in tool ? !!tool.reachesTools : tool.sourceInfo.source === "builtin"),
	);
	if (hasDiscovery) return;

	// Respect Pi's registry filters, including --exclude-tools and tools owned by other extensions.
	const missing = [...onDemand].filter((name) => !active.includes(name) && registered.some((tool) =>
		tool.name === name && tool.exposure === "deferred" && tool.namespace?.name === namespace.name,
	));
	if (missing.length) pi.setActiveTools([...active, ...missing]);
}

type Outcome =
	| { text: string; changed?: boolean; details?: Partial<BoardDetails> }
	| { error: string };

function publicTask(task: Task) {
	return {
		id: task.id, title: task.subject, status: task.status,
		board_id: task.boardId ?? "standalone",
		description: task.description, active_form: task.activeForm,
		depends_on: task.blockedBy, blocks: task.blocks,
		created_at: task.createdAt, updated_at: task.updatedAt,
		metadata: task.metadata,
	};
}

function checkFields(params: { action: string }, allowed: readonly string[]): string | undefined {
	const extra = Object.keys(params).filter((k) => k !== "action" && !allowed.includes(k));
	if (extra.length) return `${params.action} does not accept ${extra.join(", ")}`;
}

export function registerTools(pi: ExtensionAPI, store: BteStore, onChange: () => void): void {
	function register<S extends TSchema>(
		name: ToolName,
		label: string,
		description: string,
		parameters: S,
		run: (params: Static<S>) => Outcome,
	) {
		const kind = name === "board" || name === "board_doc" ? name : "task";
		pi.registerTool<S, BoardDetails>({
			name, label, description, parameters,
			...(onDemand.has(name) ? { exposure: "deferred", namespace } : { exposure: "direct" }),
			async execute(_id, params) {
				// Direct invocations must be as safe as Pi's validated tool calls.
				const input: unknown = params;
				const action = name === "board" || name === "board_doc"
					? (params as { action?: string })?.action : TASK_TOOLS[name];
				const result = Value.Check(parameters, input)
					? run(input)
					: { error: Value.Errors(parameters, input).map((err) =>
						`${err.instancePath || name}: ${err.message}`,
					).join("; ") };
				if ("error" in result) {
					return {
						content: [{ type: "text", text: `Error: ${result.error}` }],
						details: store.boardDetails({ kind, action, error: result.error }),
						isError: true,
					};
				}
				if (result.changed) onChange();
				return {
					content: [{ type: "text", text: result.text }],
					details: store.boardDetails({ kind, action, ...result.details }),
				};
			},
			renderCall(args, theme) {
				const fields = args as Record<string, unknown>;
				const hint = fields.explanation || fields.action || fields.status || fields.scope;
				const board = fields.board_id ? ` @${fields.board_id}` : "";
				const info = hint ? ` ${String(hint).slice(0, 140)}` : "";
				return new Text(theme.fg("toolTitle", theme.bold(name)) + theme.fg("muted", info + board), 0, 0);
			},
			renderResult(result, opts, theme, ctx) {
				const first = result.content[0];
				const text = first?.type === "text" ? first.text : "";
				if (ctx?.isError || result.details?.error) return new Text(theme.fg("error", text), 0, 0);
				const { details } = result;
				let summary = "";
				if (name === "update_tasks" && details) {
					summary = formatUpdateSummary(details, opts.expanded, theme);
				} else if (name === "list_tasks" && details?.focusTasks) {
					summary = formatUiTaskList(details.focusTasks, { includeBoard: details.focusBoardId === undefined, theme });
				}
				return new Text(summary || theme.fg("muted", text), 0, 0);
			},
		});
	}

	register("create_tasks", "Create tasks",
		"Append tasks (default pending); returns IDs in order. Links require existing IDs in the same scope.",
		schemas.createTasks, ({ tasks, board_id }) => {
			const result = store.createTasks({
				boardId: parseBoardRef(board_id),
				items: tasks.map((t) => ({
					subject: t.title, status: t.status, description: t.description, activeForm: t.active_form,
					blockedBy: t.depends_on, blocks: t.blocks,
				})),
			});
			if (!result.ok) return result;
			const ids = result.tasks.map((t) => t.id);
			return {
				changed: true, text: `Created ${ids.length} task(s): ${ids.join(", ")}.`,
				details: { changedIds: ids, focusTasks: result.tasks, focusBoardId: result.tasks[0].boardId ?? null },
			};
		});

	register("update_tasks", "Update tasks",
		"Patch by ID. board_id moves a task. Supplied link lists replace existing links; [] clears a list. Delete with id and status only.",
		schemas.updateTasks, ({ tasks, explanation }) => {
			for (const t of tasks) {
				if (t.status === "deleted" && Object.keys(t).length !== 2) {
					return { error: `Delete ${t.id} with just id and status.` };
				}
			}
			const result = store.updateTasks({
				items: tasks.map((t) => ({
					taskId: t.id, subject: t.title, status: t.status, boardId: parseBoardRef(t.board_id),
					description: t.description, activeForm: t.active_form, blockedBy: t.depends_on, blocks: t.blocks,
				})),
			});
			if (!result.ok) return result;
			const messages = [];
			if (result.tasks.length) messages.push(`Updated ${result.tasks.length} task(s).`);
			if (result.deletedIds.length) messages.push(`Deleted ${result.deletedIds.join(", ")}.`);
			return {
				changed: true, text: messages.join(" "),
				details: {
					focusTasks: result.tasks, changedIds: tasks.map((t) => t.id.trim()),
					deletedIds: result.deletedIds, explanation,
				},
			};
		});

	register("list_tasks", "List tasks",
		"List current tasks by default. board_id implies scope=board.",
		schemas.listTasks, ({ scope, board_id, status }) => {
			const target = store.resolveScope(scope, board_id);
			if (!target.ok) return target;
			const tasks = store.listTasks(target.scope).filter((t) => !status || t.status === status);
			return {
				text: formatTaskList(tasks, { includeBoard: target.scope === "*", includeDeps: true }),
				details: {
					scopedTasks: tasks, focusTasks: tasks,
					focusBoardId: target.scope === "*" ? undefined : target.scope,
				},
			};
		});

	register("get_tasks", "Get tasks", "Get task details as a JSON array.",
		schemas.getTasks, ({ ids }) => {
			const found: Task[] = [];
			for (const id of ids) {
				const task = store.getTask(id.trim());
				if (!task) return { error: `task ${id} not found` };
				found.push(task);
			}
			return { text: JSON.stringify(found.map(publicTask)), details: { focusTasks: found } };
		});

	register("clear_tasks", "Clear tasks", "Delete tasks in scope, keeping boards and documents.",
		schemas.clearTasks, ({ scope, board_id }) => {
			const target = store.resolveScope(scope, board_id);
			if (!target.ok) return target;
			const result = store.clearTasks({ scope: target.scope });
			if (!result.ok) return result;
			return { changed: true, text: `Cleared ${result.removed} task(s) in ${target.label}.` };
		});

	register("board", "Board",
		"Manage boards. switch, rename and delete require board_id; rename also needs title.",
		schemas.board, (params) => {
			const { action, board_id, title } = params;
			const error = checkFields(params, {
				create: ["title", "activate"], list: [], switch: ["board_id"],
				rename: ["board_id", "title"], delete: ["board_id", "delete_tasks"],
			}[action]);
			if (error) return { error };
			if (action === "list") return { text: formatBoardList(store.listBoards()) };
			if (action === "create") {
				const result = store.createBoard({ title, activate: params.activate });
				if (!result.ok) return result;
				return { changed: true, text: `Created ${result.board.id}: ${result.board.title}` };
			}
			if (!board_id) return { error: `board_id required for ${action}` };
			if (action === "switch") {
				const result = store.switchBoard(board_id === "standalone" ? null : board_id);
				if (!result.ok) return result;
				return { changed: true, text: `Active: ${board_id}` };
			}
			if (action === "rename") {
				if (!title) return { error: "title required for rename" };
				const result = store.renameBoard(board_id, title);
				if (!result.ok) return result;
				return { changed: true, text: `Renamed ${board_id} to ${result.board.title}` };
			}
			const result = store.deleteBoard(board_id, { deleteTasks: params.delete_tasks });
			if (!result.ok) return result;
			return { changed: true, text: `Deleted ${board_id}; tasks ${params.delete_tasks ? "removed" : "detached"}.` };
		});

	register("board_doc", "Board document",
		"Board notes (default active board). set requires body; title is optional.",
		schemas.boardDoc, (params) => {
			const { action, board_id, title, body } = params;
			const error = checkFields(params, action === "set" ? ["board_id", "title", "body"] : ["board_id"]);
			if (error) return { error };
			if (action === "get") {
				const state = store.getState();
				const board = board_id ? getBoard(state, board_id) : getActiveBoard(state);
				if (board_id && !board) return { error: `board ${board_id} not found` };
				return { text: formatBoardDoc(board) };
			}
			if (action === "set" && !body) return { error: "body required for set" };
			const doc = body ? { title: title?.trim(), body, updatedAt: Date.now() } : undefined;
			const result = store.setBoardDoc(doc, board_id);
			if (!result.ok) return result;
			return { changed: true, text: doc ? "Board document set." : "Board document cleared." };
		});
}
