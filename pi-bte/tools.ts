/**
 * Tool registration — board | task | board_doc
 * task writes are items[]-only: create | update
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { BteStore } from "./store.ts";
import {
	formatTaskList,
	getActiveBoard,
	getBoard,
	isListOnlyBoardToken,
	parseBoardRef,
	parseListScope,
	type Task,
} from "./types.ts";
import {
	normalizeCreateItems,
	normalizeUpdateItems,
} from "./task-params.ts";

const StatusEnum = StringEnum([
	"pending",
	"in_progress",
	"completed",
	"cancelled",
] as const);

const MutationStatusEnum = StringEnum([
	"pending",
	"in_progress",
	"completed",
	"cancelled",
	"deleted",
] as const);

/** create items: subject required; do not pass taskId. */
const CreateItemSchema = Type.Object(
	{
		subject: Type.String({
			minLength: 1,
			description: "Task title (create).",
		}),
		description: Type.Optional(Type.String()),
		activeForm: Type.Optional(Type.String()),
		status: Type.Optional(StatusEnum),
		blocks: Type.Optional(Type.Array(Type.String())),
		blockedBy: Type.Optional(Type.Array(Type.String())),
	},
	{ additionalProperties: false },
);

/** update items: taskId required; patch fields optional. */
const UpdateItemSchema = Type.Object(
	{
		taskId: Type.String({
			minLength: 1,
			description: "update only: existing task id to patch.",
		}),
		status: Type.Optional(MutationStatusEnum),
		subject: Type.Optional(Type.String()),
		description: Type.Optional(Type.String()),
		activeForm: Type.Optional(Type.String()),
		boardId: Type.Optional(
			Type.String({
				description: "update only: move task to board id or empty/standalone.",
			}),
		),
		addBlocks: Type.Optional(Type.Array(Type.String())),
		addBlockedBy: Type.Optional(Type.Array(Type.String())),
		removeBlocks: Type.Optional(Type.Array(Type.String())),
		removeBlockedBy: Type.Optional(Type.Array(Type.String())),
	},
	{ additionalProperties: false },
);

const ItemsSchema = Type.Optional(
	Type.Array(Type.Union([CreateItemSchema, UpdateItemSchema]), {
		description:
			"create: [{subject,…}]; update: [{taskId,…}]. Required for both; do not mix row shapes.",
		minItems: 1,
	}),
);

const TaskToolSchema = Type.Object(
	{
		action: StringEnum(["create", "update", "get", "list", "clear"] as const),
		items: ItemsSchema,
		taskIds: Type.Optional(
			Type.Array(Type.String(), {
				description: "get: one or more task ids.",
				minItems: 1,
			}),
		),
		boardId: Type.Optional(
			Type.String({
				description:
					"create: target board; list/clear: scope, *=all. update moves a task with items[].boardId.",
			}),
		),
	},
	{ additionalProperties: false },
);

export function registerTools(
	pi: ExtensionAPI,
	store: BteStore,
	onChange: () => void,
): void {
	// ─── board (optional multi-board) ─────────────────────────────────
	pi.registerTool({
		name: "board",
		label: "Board",
		description:
			"Optional multi-board: create | list | switch | rename | delete. Default path is task-only.",
		promptSnippet: "Optional multi-board (advanced)",
		promptGuidelines: [
			"Skip unless you need more than one task board.",
			"switch needs boardId; empty string clears active board.",
		],
		parameters: Type.Object({
			action: StringEnum([
				"create",
				"list",
				"switch",
				"rename",
				"delete",
			] as const),
			boardId: Type.Optional(
				Type.String({
					description:
						"Board id for switch/rename/delete. Empty string on switch clears active.",
				}),
			),
			title: Type.Optional(Type.String({ description: "Title for create/rename" })),
			activate: Type.Optional(
				Type.Boolean({ description: "create: make active (default true)" }),
			),
			deleteTasks: Type.Optional(
				Type.Boolean({
					description: "delete: also remove linked tasks (default false = detach)",
				}),
			),
		}),

		async execute(_id, params) {
			switch (params.action) {
				case "create": {
					const result = store.createBoard({
						title: params.title,
						activate: params.activate,
					});
					if (!result.ok) return err(store, "create", result.error, "board");
					onChange();
					return ok(
						`Created board ${result.board.id}: ${result.board.title}`,
						store.boardDetails({ kind: "board", action: "create" }),
					);
				}
				case "list": {
					const boards = store.listBoards();
					const text = boards.length
						? boards
								.map(
									(b) =>
										`${b.active ? "*" : " "} ${b.id}: ${b.title} (${b.taskCount} tasks)`,
								)
								.join("\n")
						: "No boards";
					return ok(text, store.boardDetails({ kind: "board", action: "list" }));
				}
				case "switch": {
					if (params.boardId === undefined) {
						return err(
							store,
							"switch",
							'boardId required (use "" to clear active board)',
							"board",
						);
					}
					const target = params.boardId === "" ? null : params.boardId;
					const result = store.switchBoard(target);
					if (!result.ok) return err(store, "switch", result.error, "board");
					onChange();
					return ok(
						result.activeBoardId
							? `Active board: ${result.activeBoardId}`
							: "Active board cleared (standalone task scope)",
						store.boardDetails({ kind: "board", action: "switch" }),
					);
				}
				case "rename": {
					if (!params.boardId) {
						return err(store, "rename", "boardId required", "board");
					}
					if (!params.title) {
						return err(store, "rename", "title required", "board");
					}
					const result = store.renameBoard(params.boardId, params.title);
					if (!result.ok) return err(store, "rename", result.error, "board");
					onChange();
					return ok(
						`Renamed ${result.board.id} → ${result.board.title}`,
						store.boardDetails({ kind: "board", action: "rename" }),
					);
				}
				case "delete": {
					if (!params.boardId) {
						return err(store, "delete", "boardId required", "board");
					}
					const result = store.deleteBoard(params.boardId, {
						deleteTasks: params.deleteTasks === true,
					});
					if (!result.ok) return err(store, "delete", result.error, "board");
					onChange();
					return ok(
						`Deleted board ${result.deletedId}${params.deleteTasks ? " (tasks removed)" : " (tasks detached)"}`,
						store.boardDetails({ kind: "board", action: "delete" }),
					);
				}
				default:
					return err(store, "unknown", `Unknown action: ${params.action}`, "board");
			}
		},

		renderCall(args, theme) {
			let text =
				theme.fg("toolTitle", theme.bold("board ")) + theme.fg("muted", args.action);
			if (args.boardId) text += ` ${theme.fg("accent", String(args.boardId))}`;
			if (args.title)
				text += ` ${theme.fg("dim", `"${String(args.title).slice(0, 40)}"`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, _opts, theme) {
			return renderSimple(result, theme);
		},
	});

	// ─── task (action-specific parameters) ─────────────────────────────
	pi.registerTool({
		name: "task",
		label: "Task",
		description:
			"Task actions: create/update use items[]; get uses taskIds; list/clear use boardId. create appends; update patches by taskId.",
		promptSnippet: "create/update: items[]; get: taskIds; list/clear: boardId",
		promptGuidelines: [
			"task fields: create items[{subject,…}] (+ boardId); update items[{taskId,…}] (item.boardId moves task); get taskIds; list/clear boardId (optional; *=all).",
		],
		parameters: TaskToolSchema,

		async execute(_id, params) {
			const fieldForAction: Record<string, string> = {
				create: "items",
				update: "items",
				get: "taskIds",
			};
			const requiredField = fieldForAction[params.action];
			if (requiredField && !(requiredField in params)) {
				return err(store, params.action, `${requiredField} required for ${params.action}`);
			}
			if (
				(params.action === "list" || params.action === "clear") &&
				(params.items !== undefined || params.taskIds !== undefined)
			) {
				return err(store, params.action, "list/clear only accept boardId");
			}

			const allowedFieldsByAction: Record<string, string[]> = {
				create: ["action", "items", "boardId"],
				update: ["action", "items"],
				get: ["action", "taskIds"],
				list: ["action", "boardId"],
				clear: ["action", "boardId"],
			};
			const allowedFields = allowedFieldsByAction[params.action] ?? ["action"];
			const unexpectedFields = Object.keys(params).filter(
				(field) => !allowedFields.includes(field),
			);
			if (unexpectedFields.length) {
				const fieldsByAction: Record<string, string> = {
					create: "items (+ optional boardId)",
					update: "items",
					get: "taskIds",
					list: "optional boardId",
					clear: "optional boardId",
				};
				return err(
					store,
					params.action,
					`unexpected field(s): ${unexpectedFields.join(", ")}; ${params.action} accepts ${fieldsByAction[params.action] ?? "no fields"}`,
				);
			}

			switch (params.action) {
				case "list": {
					const scope = parseListScope(params.boardId);
					const tasks = store.listTasks(scope);
					const focusBoardId =
						scope === "*"
							? undefined
							: scope === null
								? null
								: scope !== undefined
									? scope
									: store.getState().activeBoardId ?? null;
					return ok(
						tasks.length ? formatTaskList(tasks) : "No tasks",
						store.boardDetails({
							kind: "task",
							action: "list",
							scopedTasks: tasks,
							focusTasks: tasks,
							focusBoardId: scope === "*" ? undefined : focusBoardId,
						}),
					);
				}
				case "get": {
					const ids = (params.taskIds ?? [])
						.map((id) => String(id).trim())
						.filter(Boolean);
					if (!ids.length) {
						return err(store, "get", "taskIds required (non-empty array)");
					}
					const found: Task[] = [];
					for (const id of ids) {
						const t = store.getTask(id);
						if (!t) return err(store, "get", `task ${id} not found`);
						found.push(t);
					}
					return ok(
						JSON.stringify(found.length === 1 ? found[0] : found, null, 2),
						store.boardDetails({
							kind: "task",
							action: "get",
							changedIds: found.map((t) => t.id),
							focusTasks: found,
						}),
					);
				}
				case "create": {
					if (isListOnlyBoardToken(params.boardId)) {
						return err(
							store,
							"create",
							'boardId "*" / "all" is only valid for task list/clear',
						);
					}
					const items = normalizeCreateItems(params.items);
					if (!items.ok) return err(store, "create", items.error);
					const result = store.createTasks({
						items: items.value,
						boardId: parseBoardRef(params.boardId),
					});
					if (!result.ok) return err(store, "create", result.error);
					onChange();
					const link =
						result.tasks[0]?.boardId
							? ` (board ${result.tasks[0].boardId})`
							: " (standalone)";
					const summary = result.tasks
						.map((t) => `${t.id}: ${t.subject}`)
						.join("; ");
					return ok(
						`Created ${result.tasks.length} task(s)${link}: ${summary}`,
						store.boardDetails({
							kind: "task",
							action: "create",
							changedIds: result.tasks.map((t) => t.id),
							focusTasks: result.tasks,
							focusBoardId: result.tasks[0]?.boardId ?? null,
						}),
					);
				}
				case "update": {
					const items = normalizeUpdateItems(params.items);
					if (!items.ok) return err(store, "update", items.error);
					for (const it of items.value) {
						if (isListOnlyBoardToken(it.boardId)) {
							return err(
								store,
								"update",
								'boardId "*" / "all" is only valid for task list/clear',
							);
						}
					}
					const result = store.updateTasks({
						items: items.value.map((it) => ({
							...it,
							boardId:
								it.boardId === undefined ? undefined : parseBoardRef(it.boardId),
						})),
					});
					if (!result.ok) return err(store, "update", result.error);
					onChange();
					const summary = result.tasks
						.map((t) => `${t.id}→${t.status}: ${t.subject}`)
						.join("; ");
					return ok(
						`Updated ${result.tasks.length} task(s): ${summary}`,
						store.boardDetails({
							kind: "task",
							action: "update",
							changedIds: result.tasks.map((t) => t.id),
							focusTasks: result.tasks,
						}),
					);
				}
				case "clear": {
					const scope = parseListScope(params.boardId);
					const result = store.clearTasks({ scope });
					if (!result.ok) return err(store, "clear", result.error);
					onChange();
					return ok(
						`Cleared ${result.removed} task(s)`,
						store.boardDetails({ kind: "task", action: "clear" }),
					);
				}
				default:
					return err(store, "unknown", `Unknown action: ${params.action}`);
			}
		},

		renderCall(args, theme) {
			let text =
				theme.fg("toolTitle", theme.bold("task ")) + theme.fg("muted", args.action);
			if (args.boardId) text += ` ${theme.fg("accent", `@${String(args.boardId)}`)}`;
			const n = Array.isArray(args.items) ? args.items.length : 0;
			if (n > 0) text += ` ${theme.fg("dim", `${n} item(s)`)}`;
			const ids = Array.isArray(args.taskIds) ? args.taskIds.length : 0;
			if (ids > 0) text += ` ${theme.fg("accent", `${ids} id(s)`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, _opts, theme) {
			return renderSimple(result, theme);
		},
	});

	// ─── board_doc ────────────────────────────────────────────────────
	pi.registerTool({
		name: "board_doc",
		label: "Board Doc",
		description:
			"Optional design notes on a board. get | set | clear.",
		promptSnippet: "Optional design notes",
		promptGuidelines: [
			"Skip unless you need long design notes; task progress uses the task tool.",
		],
		parameters: Type.Object({
			action: StringEnum(["get", "set", "clear"] as const),
			boardId: Type.Optional(Type.String()),
			title: Type.Optional(Type.String()),
			body: Type.Optional(Type.String()),
		}),

		async execute(_id, params) {
			const boardId =
				typeof params.boardId === "string" ? params.boardId.trim() || undefined : undefined;
			const state = store.getState();
			const targetId = boardId ?? state.activeBoardId;

			if (params.action === "get") {
				if (boardId && !getBoard(state, boardId)) {
					return err(store, "get", `board ${boardId} not found`, "board_doc");
				}
				if (!targetId) {
					return ok(
						"No board selected and no document.",
						store.boardDetails({ kind: "board_doc", action: "get" }),
					);
				}
				const board = getBoard(state, targetId) ?? getActiveBoard(state);
				const doc = board?.doc;
				if (!doc) {
					return ok(
						`No document on ${targetId}.`,
						store.boardDetails({ kind: "board_doc", action: "get" }),
					);
				}
				return ok(
					`# ${doc.title ?? board?.title ?? "Board"}\n\n${doc.body}`,
					store.boardDetails({ kind: "board_doc", action: "get" }),
				);
			}

			if (params.action === "clear") {
				const result = store.setBoardDoc(undefined, boardId);
				if (!result.ok) {
					return {
						content: [{ type: "text" as const, text: `Error: ${result.error}` }],
						details: store.boardDetails({
							kind: "board_doc",
							action: "clear",
							error: result.error,
						}),
						isError: true,
					};
				}
				onChange();
				return ok(
					"Board document cleared.",
					store.boardDetails({ kind: "board_doc", action: "clear" }),
				);
			}

			if (!params.body?.trim()) {
				return {
					content: [{ type: "text" as const, text: "Error: body required for set" }],
					details: store.boardDetails({
						kind: "board_doc",
						action: "set",
						error: "body required",
					}),
					isError: true,
				};
			}

			const result = store.setBoardDoc(
				{
					title: params.title?.trim() || undefined,
					body: params.body,
					updatedAt: Date.now(),
				},
				boardId,
			);
			if (!result.ok) {
				return {
					content: [{ type: "text" as const, text: `Error: ${result.error}` }],
					details: store.boardDetails({
						kind: "board_doc",
						action: "set",
						error: result.error,
					}),
					isError: true,
				};
			}
			onChange();
			return ok(
				`Board document set (${params.body.length} chars)${params.title ? `: ${params.title}` : ""}`,
				store.boardDetails({ kind: "board_doc", action: "set" }),
			);
		},
	});
}

function ok(text: string, details: ReturnType<BteStore["boardDetails"]>) {
	return {
		content: [{ type: "text" as const, text }],
		details,
	};
}

function err(
	store: BteStore,
	action: string,
	message: string,
	kind: "task" | "board" | "board_doc" = "task",
) {
	return {
		content: [{ type: "text" as const, text: `Error: ${message}` }],
		details: store.boardDetails({ kind, action, error: message }),
		isError: true,
	};
}

function renderSimple(
	result: { content: Array<{ type: string; text?: string }>; isError?: boolean },
	theme: { fg: (c: string, t: string) => string },
) {
	const t = result.content[0];
	const msg = t?.type === "text" ? (t.text ?? "") : "";
	if (result.isError) return new Text(theme.fg("error", msg), 0, 0);
	return new Text(theme.fg("success", "✓ ") + theme.fg("muted", msg), 0, 0);
}
