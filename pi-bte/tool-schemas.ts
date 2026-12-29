/** Public tool protocol. Keep each task operation a single, closed object. */
import { Type } from "typebox";
import { TASK_STATUSES } from "./types.ts";

const closed = { additionalProperties: false };
const nonBlank = Type.String({ pattern: "\\S" });
const boardId = Type.String({ pattern: "^b[0-9]+$" });
const target = Type.String({ pattern: "^(b[0-9]+|standalone)$" });
const scope = Type.Enum(["current", "standalone", "board", "all"], {
	type: "string",
	description: 'Only "board" takes board_id. Current = active board or standalone.',
});
const status = Type.Enum(TASK_STATUSES, { type: "string" });
const links = Type.Array(nonBlank);
const taskFields = {
	description: Type.Optional(Type.String()),
	active_form: Type.Optional(Type.String({ description: "In-progress label." })),
	depends_on: Type.Optional(links),
	blocks: Type.Optional(links),
};
const createRow = Type.Object({
	title: nonBlank,
	status: Type.Optional(status),
	...taskFields,
}, closed);
const updateRow = Type.Object({
	id: nonBlank,
	status: Type.Optional(Type.Enum([...TASK_STATUSES, "deleted"], { type: "string" })),
	title: Type.Optional(nonBlank),
	board_id: Type.Optional(target),
	...taskFields,
}, { ...closed, minProperties: 2 });

export const createTasks = Type.Object({
	tasks: Type.Array(createRow, { minItems: 1 }),
	board_id: Type.Optional(target),
}, closed);
export const updateTasks = Type.Object({
	tasks: Type.Array(updateRow, { minItems: 1 }),
	explanation: Type.Optional(nonBlank),
}, closed);
export const getTasks = Type.Object({ ids: Type.Array(nonBlank, { minItems: 1 }) }, closed);
export const listTasks = Type.Object({
	scope: Type.Optional(scope),
	board_id: Type.Optional(boardId),
	status: Type.Optional(status),
}, closed);
export const clearTasks = Type.Object({ scope, board_id: Type.Optional(boardId) }, closed);

export const board = Type.Object({
	action: Type.Enum(["create", "list", "switch", "rename", "delete"], { type: "string" }),
	board_id: Type.Optional(target),
	title: Type.Optional(nonBlank),
	activate: Type.Optional(Type.Boolean({ description: "Activate on create (default true)." })),
	delete_tasks: Type.Optional(Type.Boolean({ description: "Also delete tasks instead of detaching." })),
}, closed);
export const boardDoc = Type.Object({
	action: Type.Enum(["get", "set", "clear"], { type: "string" }),
	board_id: Type.Optional(boardId),
	title: Type.Optional(nonBlank),
	body: Type.Optional(nonBlank),
}, closed);
