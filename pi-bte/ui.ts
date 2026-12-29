/** Status line and widget helpers for pi-bte. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	countByStatus,
	formatTaskBody,
	getActiveBoard,
	TASK_STATUSES,
	tasksInScope,
	type BoardDetails,
	type BteConfig,
	type BteState,
	type Task,
	type TaskStatus,
} from "./types.ts";

/**
 * Pi caps each extension widget string[] at 10 lines
 * (`InteractiveMode.MAX_WIDGET_LINES`). Board + tasks + footer must fit.
 */
export const PI_MAX_WIDGET_LINES = 10;

type Theme = ExtensionContext["ui"]["theme"];
const styles = {
	pending: { mark: "○", color: "muted", label: "待办" },
	in_progress: { mark: "●", color: "accent", label: "进行" },
	completed: { mark: "●", color: "success", label: "完成" },
	cancelled: { mark: "○", color: "dim", label: "取消" },
} as const;

/** Pi Web 0.22 reports TUI mode but drops ANSI strikethrough in widgets and notices. */
const piWeb = Symbol.for("@agegr/pi-web/session-liveness/v1");

function paintTask(status: TaskStatus, id: string, theme?: Theme, title?: string): string {
	const { mark, color, label } = styles[status];
	// Update receipts have only an ID; task rows keep it before the status and title.
	let text = title ?? id;
	if (status === "completed" || status === "cancelled") {
		const struck = piWeb in globalThis ? text : theme?.strikethrough?.(text) ?? text;
		if (struck !== text) text = struck;
		else text = title === undefined ? `${id} (${label})` : `(${label}) ${title}`;
	}
	const idBit = title === undefined ? "" : `${theme ? theme.fg("dim", id) : id} `;
	if (!theme) return `${mark} ${idBit}${text}`;
	return `${theme.fg(color, mark)} ${idBit}${theme.fg(color, text)}`;
}

export function formatUiTaskList(
	tasks: Task[],
	options?: { includeBoard?: boolean; includeActiveForm?: boolean; theme?: Theme },
): string {
	if (!tasks.length) return "无任务";
	const { theme, includeBoard, includeActiveForm } = options ?? {};
	return tasks.map((task) => {
		const id = includeBoard ? `${task.id}@${task.boardId ?? "standalone"}` : task.id;
		const title = formatTaskBody(task, { includeId: false, includeDeps: true, includeActiveForm });
		return paintTask(task.status, id, theme, title);
	}).join("\n");
}

export interface WidgetTaskSelection {
	shown: Task[];
	hidden: Task[];
}

function compareId(a: string, b: string): number {
	return a.localeCompare(b, undefined, { numeric: true });
}

function truncateTitle(title: string, max: number): string {
	const t = title.trim().replace(/[\r\n]+/g, " ");
	if (t.length <= max) return t;
	return max <= 1 ? "…" : `${t.slice(0, max - 1)}…`;
}

/** The board title belongs above the list, not in the shared footer. */
export function formatBoardHeaderPlain(state: BteState): string | undefined {
	if (!state.boards.length) return undefined;
	const active = getActiveBoard(state);
	const others = state.boards.length - (active ? 1 : 0);
	const title = active ? `${active.id} ${truncateTitle(active.title, others ? 28 : 40)}` : "独立";
	return others ? `${title} (+${others})` : title;
}

/**
 * Task pick for a line budget (tasks + optional footer only).
 * - fits → show all, normal order
 * - over → keep active first, then pending, then finished (large ids first)
 * - display the selected rows in their original order
 */
export function selectWidgetTasks(
	tasks: Task[],
	capacity: number,
): WidgetTaskSelection {
	const ordered = [...tasks];
	if (capacity <= 0) return { shown: [], hidden: ordered };
	if (ordered.length <= capacity) return { shown: ordered, hidden: [] };

	const slots = Math.max(0, capacity - 1);
	const priority = [
		...ordered.filter((t) => t.status === "in_progress"),
		...ordered.filter((t) => t.status === "pending"),
	];
	if (priority.length < slots) {
		const finished = ordered.filter((t) => t.status === "completed" || t.status === "cancelled");
		priority.push(...finished.sort((a, b) => compareId(b.id, a.id)).slice(0, slots - priority.length));
	}
	const visible = new Set(priority.slice(0, slots));
	const shown = ordered.filter((t) => visible.has(t));
	const hidden = ordered.filter((t) => !visible.has(t));
	return { shown, hidden };
}

/** Lines left for tasks + footer after optional board header. */
export function widgetTaskCapacity(hasHeader: boolean): number {
	return Math.max(0, PI_MAX_WIDGET_LINES - (hasHeader ? 1 : 0));
}

/** The ellipsis counts omitted rows, not additional work. */
export function formatWidgetMoreLine(sel: WidgetTaskSelection): string {
	if (!sel.hidden.length) return "";
	const counts = countByStatus(sel.hidden);
	const bits = TASK_STATUSES.filter((s) => counts[s]).map((s) => `${styles[s].label}${counts[s]}`);
	return `… ${bits.join(" ")}`;
}

/** Plan header + selection under Pi's budget. */
export function planWidgetLayout(
	state: BteState,
	tasks = tasksInScope(state),
): {
	headerPlain?: string;
	selection: WidgetTaskSelection;
} {
	const headerPlain = formatBoardHeaderPlain(state);
	const selection = selectWidgetTasks(
		tasks,
		widgetTaskCapacity(Boolean(headerPlain)),
	);
	return { headerPlain, selection };
}

/** Keep completed/total in the same position through the final update. */
function progress(tasks: Task[]) {
	const { pending, in_progress: active, completed, cancelled } = countByStatus(tasks);
	const open = active + pending > 0;
	const done = completed > 0 && completed === tasks.length;
	const parts = [tasks.length ? `${completed}/${tasks.length}` : "空"];
	if (active) parts.push(`${styles.in_progress.mark}${active}`);
	if (cancelled) parts.push(`${styles.cancelled.label}${cancelled}`);
	const color = active ? "accent" : done ? "success" : open ? "muted" : "dim";
	return { open, text: parts.join(" "), color } as const;
}

/** Render the affected rows from this result, never from a later store snapshot. */
export function formatUpdateSummary(details: BoardDetails, expanded: boolean, theme?: Theme): string {
	const changes = [
		...(details.deletedIds ?? []).map((id) => `删除 ${id}`),
		...(details.focusTasks ?? []).map((t) => paintTask(t.status, t.id, theme)),
	];
	if (!expanded && changes.length > 3) changes.splice(3, changes.length, `+${changes.length - 3}`);
	return changes.join(" · ");
}

export function refreshUi(
	ctx: ExtensionContext,
	state: BteState,
	config: BteConfig,
): void {
	if (!ctx.hasUI || !config.showWidget) {
		ctx.ui.setStatus("bte", undefined);
		ctx.ui.setWidget("bte", undefined);
		return;
	}

	const theme = ctx.ui.theme;
	const tasks = tasksInScope(state);
	const { open, text, color } = progress(tasks);
	const scope = state.boards.length ? `${state.activeBoardId ?? "独立"} ` : "";
	const elsewhere = !tasks.length && state.tasks.length ? ` +${state.tasks.length}` : "";
	const footer = !scope && !tasks.length ? "无任务" : `${scope}${text}${elsewhere}`;
	ctx.ui.setStatus("bte", theme.fg(color, footer));
	if (!open) {
		ctx.ui.setWidget("bte", undefined);
		return;
	}

	const { headerPlain, selection } = planWidgetLayout(state, tasks);
	const lines: string[] = [];
	if (headerPlain) {
		lines.push(theme.fg(state.activeBoardId ? "muted" : "dim", headerPlain));
	}
	const idWidth = Math.max(0, ...selection.shown.map((t) => t.id.length));
	for (const t of selection.shown) {
		const label = t.status === "in_progress" && t.activeForm ? t.activeForm : t.subject;
		lines.push(paintTask(t.status, t.id.padEnd(idWidth), theme, label.replace(/[\r\n]+/g, " ")));
	}
	if (selection.hidden.length > 0) {
		lines.push(theme.fg("dim", formatWidgetMoreLine(selection)));
	}

	// Hard cap (should already fit).
	const capped = lines.slice(0, PI_MAX_WIDGET_LINES);
	ctx.ui.setWidget("bte", capped.length ? capped : undefined);
}

/** Human-facing overview only. The board tool keeps its original wire format. */
export function formatBoardOverview(state: BteState): string {
	if (!state.boards.length) return "No boards";
	const groups = new Map<string | undefined, Task[]>();
	for (const task of state.tasks) {
		const group = groups.get(task.boardId);
		if (group) group.push(task);
		else groups.set(task.boardId, [task]);
	}
	const row = (id: string | undefined, name: string) => {
		const mark = id === state.activeBoardId ? "*" : " ";
		return `${mark} ${name}  ${progress(groups.get(id) ?? []).text}`;
	};
	const lines = state.boards.map((b) => row(b.id, `${b.id}: ${b.title.replace(/[\r\n]+/g, " ")}`));
	if (!state.activeBoardId || groups.has(undefined)) lines.push(row(undefined, "独立"));
	return lines.join("\n");
}

export function formatStatusText(state: BteState, theme?: Theme): string {
	if (!state.boards.length && !state.tasks.length) return "无任务";
	const active = getActiveBoard(state);
	const scoped = tasksInScope(state);
	const lines = [state.boards.length ? formatBoardOverview(state) : progress(scoped).text];

	if (active?.doc) {
		lines.push(
			`doc: ${active.doc.title ?? "(untitled)"} (${active.doc.body.length} chars)`,
		);
	}

	if (scoped.length) {
		lines.push("");
		if (state.boards.length > 1 || state.tasks.length > scoped.length) {
			lines.push(active ? `${active.id}:` : "独立:");
		}
		lines.push(formatUiTaskList(scoped, { includeActiveForm: true, theme }));
	}
	return lines.join("\n");
}
