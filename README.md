# pi-custom-extensions

Personal custom extensions for the [pi coding agent](https://pi.dev), living in
`~/.pi/agent/extensions/`. This repo is a backup of hand-written extensions only;
npm/git package extensions declared in `settings.json` are not tracked here.
Extensions here are auto-loaded by directory discovery unless they opt out;
`session-prune/` and `pi-channels/` opt out (see their READMEs) and are loaded
explicitly.

## Extensions

| Extension | Type | Purpose |
|-----------|------|---------|
| `client-mimic/` | dir | Rewrites provider requests and prompts for Codex CLI, Claude Code, and an Antigravity CLI-shaped profile. Ordinary `/mimic` commands save per conversation across reloads and resumes. `/mimic defaults` edits the template for new sessions. |
| `pi-sleep/` | dir | Agent-callable `sleep({ seconds, message? })`: ends the current run and resumes with a timed wake message; `/sleep status`, `cancel`, and `wake`, with deadline recovery after reload/resume. |
| `kun-retry/` | dir | Configurable retry: override built-in retry count/backoff, extra HTTP status codes and error patterns, stall watchdog, and `/retry-nl` unlimited mode. |
| `session-rollover/` | dir | Opt-in `/rollover on` (session) or `/rollover global on` (persistent, including subagents): recognizes session-limit errors from any provider or endpoint by pattern and continues automatically: rotate the remote session identity, compact, then resume the current turn. Off by default; only the global switch survives reload. |
| `session-error-clean/` | dir | Removes persisted error entries and encrypted reasoning signatures (`thinkingSignature`, `\|fc_*`, `msg_*`) from session files with `ctx.switchSession()` live reload, plus outbound Responses `before_provider_request` reasoning compatibility guard (`/clean-errors`). |
| `pi-bte/` | dir | Task and board tracking, with agent tools and a TUI. |
| `pi-loop/` | dir | Scheduled prompt loops and one-shot reminders. |
| `stream-tail-guard/` | dir | Close completed SSE streams while preserving provider validation and request cancellation; shares request ownership with `kun-retry`. |
| `pi-channels/` | dir (**opt-in**) | Multi-channel companion (Telegram first): queue, progress drafts, media, attach, connect lock. Replaces `@llblab/pi-telegram`. **Not auto-discovered** — no `index.ts` and no `pi.extensions` manifest; load it per session with `pi -e ~/.pi/agent/extensions/pi-channels/extension.ts`. |
| `prompt-cache-key/` | dir | Session-affinity `X-Session-ID` header on every provider request (default on), plus an opt-in `prompt_cache_key` body field for OpenAI-compatible Chat Completions endpoints, with per-provider auto-disable when a gateway rejects a parameter. |
| `compact-model/` | dir | Run compaction with a dedicated provider/model while retaining Pi's summary format and cut points. Uses the current session's client-mimic service for compaction requests. `/compact-model` command. |
| `compact-turns/` | dir | `/compact-turns` triggers compaction every N completed exchanges in the current session or globally, with independent counters. |
| `session-prune/` | dir (**opt-in**) | Trim the current session context to the messages that still matter: the `session_prune` agent tool + `/prune` command on top of append-only `ContextEditEntry`s (targeted pruning instead of compaction, with undo and tool-call/result safety). **Not auto-discovered** — no `index.ts` and no `pi.extensions` manifest; load it per session with `pi -e ~/.pi/agent/extensions/session-prune/extension.ts`. |

## Design proposals

- [Local credential-redaction gateway](docs/credential-gateway-design.md): independent
  local processing with Pi and other client adapters, research references, API
  proposals, and security boundaries. **Design only; not implemented.**

## Layout

Source files live directly in the directory named for the extension or channel
package, without an intermediate `src/` directory. Auto-loaded extensions declare
`pi.extensions: ["./index.ts"]` in `package.json`; that root `index.ts` contains
the implementation. `pi-channels/extension.ts` delegates to its named packages.
`session-prune` and `pi-channels` keep their explicit `extension.ts` entries and
remain opt-in.

```
~/.pi/agent/extensions/
├── client-mimic/
│   ├── package.json         # pi.extensions → ./index.ts
│   ├── index.ts             # hooks and commands
│   ├── config.ts            # modules and colocated tests live here
│   └── prompts/
├── compact-model/
│   ├── index.ts
│   ├── config.ts
│   ├── decide.ts
│   └── test/
├── compact-turns/
│   ├── index.ts             # /compact-turns and session hooks
│   └── test/
├── kun-retry/
│   ├── index.ts
│   ├── retry-patch.ts
│   ├── watchdog.ts
│   └── test/
├── pi-bte/
│   ├── index.ts
│   ├── store.ts
│   ├── tools.ts
│   └── test/
├── pi-loop/
│   ├── index.ts
│   ├── parse.ts
│   └── test/
├── pi-sleep/
│   ├── index.ts
│   └── test/
├── prompt-cache-key/
│   ├── index.ts
│   ├── config.ts
│   └── test/
├── session-error-clean/
│   ├── index.ts
│   ├── clean.ts
│   ├── sanitize.ts
│   └── test/
├── session-rollover/
│   ├── index.ts             # /rollover on, off, status; rotate → compact → continue
│   └── test/
├── session-prune/
│   ├── extension.ts         # explicit loading only; no index.ts or pi.extensions
│   ├── plan.ts              # selectors and pairing closure
│   ├── rows.ts              # session projection → planner rows
│   ├── ops.ts               # ledger records, drafts, undo, appending
│   └── test/
├── stream-tail-guard/
│   ├── index.ts
│   ├── fetch-guard.ts
│   ├── sse.ts
│   └── test/
├── shared/
│   ├── request-control.ts   # shared helpers; no extension entry
│   ├── request-runtime.ts
│   └── session-limit.ts     # shared matcher and toggle event for kun-retry
└── pi-channels/
    ├── extension.ts         # explicit loading only; no index.ts or pi.extensions
    ├── packages/core/       # index.ts, runtime.ts, and other runtime modules
    ├── packages/telegram/   # index.ts, adapter.ts, transport.ts, ...
    ├── packages/qqbot/      # index.ts, adapter.ts, gateway.ts, ...
    └── packages/extension/  # index.ts contains Pi commands/tools wiring
```

For `client-mimic`, set a profile's `systemPrompt` to `{"mode":"file"}` to use
the bundled prompt from `client-mimic/prompts/`: `codex.md` for Codex and
Codex Lite, `claude-code.md` for Claude Code. Set `file` only for a custom path.

## Not tracked

`node_modules/`, `cache/`, build output, and any secret files (`auth.json`,
`telegram.json`, `channels.json`, `*.key`, `*.pem`, `.env*`) are excluded via `.gitignore`.

## Restore on a new machine

```bash
git clone <this-repo> ~/.pi/agent/extensions
```

Then declare package extensions in `~/.pi/agent/settings.json` as usual.

`pi-channels` needs no npm install (relative TS imports). Load it explicitly with
`pi -e ~/.pi/agent/extensions/pi-channels/extension.ts`, configure
`~/.pi/agent/channels.json`, then `/channel-setup` / `/channel-connect`.
