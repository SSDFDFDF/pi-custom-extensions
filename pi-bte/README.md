# pi-bte — Board & Task Extension

Structured task/board tools for Pi agents. **No plan mode, no tool locks, no goal binding.**

## Quick start

No board is needed. Append steps with `create_tasks`:

```json
{
  "tasks": [
    { "title": "Map auth", "status": "in_progress" },
    { "title": "Add tests" }
  ]
}
```

Use the returned IDs to patch only the changed tasks with `update_tasks`:

```json
{
  "tasks": [
    { "id": "t1", "status": "completed" },
    { "id": "t2", "status": "in_progress", "depends_on": ["t1"] }
  ],
  "explanation": "Auth mapped; starting regression tests."
}
```

Each write is a non-empty batch. A failed batch commits nothing. Multiple tasks may be
`in_progress`. `explanation` describes a single update in the UI, not a task or board note.

## Model tools

Pi declares `create_tasks`, `update_tasks` and `list_tasks` directly. With `tool_search` or
`codemode` active, the other four tools are discoverable under `bte` (e.g. search for `bte`).
Without either, pi-bte makes those tools directly available at session start and on tree
changes. It respects Pi's registry filters and never enables discovery tools itself.

| Tool | Arguments and behavior |
|------|------------------------|
| `create_tasks` | `tasks: [{title, …}]`, optional `board_id`. Appends; returns IDs in input order. |
| `update_tasks` | `tasks: [{id, …}]`, optional `explanation`. Omitted tasks and fields are kept. |
| `list_tasks` | `{}` for current tasks, optional `status`, `board_id` or `scope`. Does not switch boards. |
| `get_tasks` | `ids: ["t1", …]`. Returns a JSON array even for one ID. |
| `clear_tasks` | Explicit `scope` required. Removes tasks only, never boards or documents. |
| `board` | `action`: `create` (optional `title`, `activate`, default active), `list`, `switch` (`board_id` or `"standalone"`), `rename` (`board_id`, `title`), `delete` (`board_id`, optional `delete_tasks`, default detach). |
| `board_doc` | `action`: `get`, `set` (`body` required, `title` optional), or `clear`. Optional `board_id`, otherwise the active board. |

Task fields: `title`, `description`, `active_form` (widget override), `status`
(`pending` by default, `in_progress`, `completed`, `cancelled`), `depends_on` and `blocks`.
The two dependency lists are independent. They reference existing tasks in the same scope,
not new tasks in the same create batch. On update a supplied list replaces that list;
`[]` clears it. Use `get_tasks` to read current links before editing them.

- Move a task with `update_tasks` → `{"tasks":[{"id":"t2","board_id":"b1"}]}`.
  Moving removes links to the old scope. Use `"standalone"` to detach.
- Delete a task with `update_tasks` → `{"tasks":[{"id":"t2","status":"deleted"}]}`.
  No other fields are allowed on this row. Unlike `cancelled`, deletion removes the task.
- `scope` is `current` (active board or standalone), `standalone`, `board` (requires `board_id`),
  or `all`. `list_tasks` also accepts `{"board_id":"b1"}` without `scope`.
  To clear one board pass `{"scope":"board","board_id":"b1"}`. Other scopes reject `board_id`.

## User commands

```text
/bte                         Current status (aliases: /bte status, /bte show)
/bte list [--all | --board <id> | --standalone]
/bte boards
/bte new <title>             Create and activate a board
/bte switch <id|standalone>
/bte doc                     Read the active board document
/bte clear [--all | --board <id> | --standalone] [--doc]
/bte config [key=value]
/bte help
```

`/bte clear` defaults to the current scope. `--doc` additionally clears the selected
board document(s); it cannot be used for standalone tasks. Unknown or conflicting flags
are rejected before any write. `/bte clear --all` requires interactive confirmation and
is cancelled if the state changes while the dialog is open. The model's `clear_tasks`
uses explicit scope selection, not the slash-command dialog.

## Upgrading from 0.2

The `task` tool is no longer registered. Replace `action` with the corresponding tool
name, `items` with `tasks`, `subject` with `title`, `taskId`/`taskIds` with `id`/`ids`,
`boardId` with `board_id`, and `deleteTasks` with `delete_tasks`. Update any explicit tool
allowlists as well. Existing sessions need no migration: reconstruction reads legacy `task`
results and new results in branch order. Tool `details.tasks` always contains the full
internal snapshot, even when `scopedTasks` contains a filtered list. `focusTasks` excludes
deleted tasks; `deletedIds` records removals.

## UI

- Task rows use `○` (muted pending) and `●` (highlighted active). Completed tasks
  use `●` in the success color and cancelled ones a dim `○`, both struck through.
  Pi Web and plain text put the status between the ID and title, e.g.
  `● t1 (完成) 分析源码` or `○ t2 (取消) 发布`, so it survives title truncation.
  Model-facing lists keep their text checkboxes.
- The footer keeps completed/total in place: `无任务` → `0/3` → `1/3 ●1` → `3/3`.
  `2/3 取消1` means two completed and one cancelled. Pending counts are implicit.
- `b1 空 +3` means b1 is empty with three tasks elsewhere. `/bte boards` shows
  titles and progress by scope (`*` current, `独立` standalone).
- Empty and finished scopes use only the footer. The widget returns when a task opens.
  `/bte` still shows all tasks in the current scope, including completed and cancelled ones.
- Update results show up to three affected IDs using the same task styles.
  Expand the result for the rest. Model receipts stay short.

### Widget layout (≤10 lines total)

Pi hard-caps each extension widget at **10 lines**. bte uses that budget only (no extra soft cap):

```text
[0–1] b1 Auth (+1)
[0–N] tasks (normal list order)
[0–1] … 待办1 完成3
```

- `(+N)` counts other boards on the **same** header line.
- Over budget: keep **in progress** first, then pending, then finished (larger IDs first).
  Selected tasks stay in their original order.
- `…` counts hidden rows by status without relying on color.

Hide both the footer and widget without changing model context:

```text
/bte config showWidget=false
```

## Persistence

Session custom entry `bte-state` + tool-result `details`. Rebuilt from the active branch.
When `injectContext` is on, Pi receives live state in a separate `task_board` prompt section
(appended as text for a forced prompt). No tasks and no boards means no extra context.

Config: `~/.pi/agent/pi-bte.config.json`

```json
{ "injectContext": true, "showWidget": true }
```

## Install

Sources live directly in this extension directory; `package.json` declares `./index.ts` as the `pi.extensions` entry.

```bash
cd ~/.pi/agent/extensions/pi-bte
npm install
npm test
```

`/reload` or restart Pi after changes.
