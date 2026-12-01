# pi-custom-extensions

Personal custom extensions for the [pi coding agent](https://pi.dev), living in
`~/.pi/agent/extensions/`. This repo is a backup of hand-written extensions only;
npm/git package extensions declared in `settings.json` are not tracked here.
Extensions here are auto-loaded by directory discovery unless they opt out;
`session-prune/` opts out (see its README) and is loaded explicitly.

## Extensions

| Extension | Type | Purpose |
|-----------|------|---------|
| `client-mimic/` | dir | Rewrites outgoing provider headers/body to mimic Codex CLI / Claude Code, owns system-prompt transformation (neutral rewrite or per-profile prompt files), and publishes a versioned rewrite service on `Symbol.for("pi.client-mimic.rewrite-service")` so out-of-band requests (compaction) can reuse it. Supersedes the former `neutral-system-prompt.ts`. |
| `kun-retry/` | dir | Configurable retry: override built-in retry count/backoff, extra HTTP status codes and error patterns, stall watchdog, and `/retry-nl` unlimited mode. |
| `session-error-clean/` | dir | Removes persisted error entries and encrypted reasoning signatures (`thinkingSignature`, `\|fc_*`, `msg_*`) from session files with `ctx.switchSession()` live reload, plus outbound Responses `before_provider_request` reasoning compatibility guard (`/clean-errors`). |
| `pi-bte/` | dir | Task and board tracking, with agent tools and a TUI. |
| `pi-loop/` | dir | Scheduled prompt loops and one-shot reminders. |
| `pi-channels/` | dir | Multi-channel companion (Telegram first): queue, progress drafts, media, attach, connect lock. Replaces `@llblab/pi-telegram`. |
| `prompt-cache-key/` | dir | Session-affinity `X-Session-ID` header on every provider request (default on), plus an opt-in `prompt_cache_key` body field for OpenAI-compatible Chat Completions endpoints, with per-provider auto-disable when a gateway rejects a parameter. |
| `compact-model/` | dir | Run compaction (context summarization) with a dedicated provider/model: reuses pi's official `compact()` so summary format and cut points stay identical, only the LLM changes. Consumes client-mimic's published rewrite service so compaction requests carry the same client identity as normal turns. `/compact-model` command; zero footprint until configured. |
| `session-prune/` | dir (**opt-in**) | Trim the current session context to the messages that still matter: the `session_prune` agent tool + `/prune` command on top of append-only `ContextEditEntry`s (targeted pruning instead of compaction, with undo and tool-call/result safety). **Not auto-discovered** — no `index.ts` and no `pi.extensions` manifest; load it per session with `pi -e ~/.pi/agent/extensions/session-prune/extension.ts`. |

## Layout

Source files live directly in the directory named for the extension or channel
package, without an intermediate `src/` directory. Auto-loaded extensions declare
`pi.extensions: ["./index.ts"]` in `package.json`; that root `index.ts` contains
the implementation. `pi-channels/index.ts` delegates to its named packages.
`session-prune` keeps its explicit `extension.ts` entry and remains opt-in.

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
├── prompt-cache-key/
│   ├── index.ts
│   ├── config.ts
│   └── test/
├── session-error-clean/
│   ├── index.ts
│   ├── clean.ts
│   ├── sanitize.ts
│   └── test/
├── session-prune/
│   ├── extension.ts         # explicit loading only; no index.ts or pi.extensions
│   ├── plan.ts              # selectors and pairing closure
│   ├── rows.ts              # session projection → planner rows
│   ├── ops.ts               # ledger records, drafts, undo, appending
│   └── test/
└── pi-channels/
    ├── index.ts             # Pi discovery entry (manifest: ./index.ts)
    ├── packages/core/       # index.ts, runtime.ts, and other runtime modules
    ├── packages/telegram/   # index.ts, adapter.ts, transport.ts, ...
    ├── packages/qqbot/      # index.ts, adapter.ts, gateway.ts, ...
    └── packages/extension/  # index.ts contains Pi commands/tools wiring
```

Example per-profile prompt files for `client-mimic`'s file mode live inside the
repo at `client-mimic/prompts/` (`codex.md`, `claude-code.md`), so they back up
and restore with the repo. Reference them from the config with a path relative
to `~/.pi/agent`, e.g. `extensions/client-mimic/prompts/codex.md`.

## Not tracked

`node_modules/`, `cache/`, build output, and any secret files (`auth.json`,
`telegram.json`, `channels.json`, `*.key`, `*.pem`, `.env*`) are excluded via `.gitignore`.

## Restore on a new machine

```bash
git clone <this-repo> ~/.pi/agent/extensions
```

Then declare package extensions in `~/.pi/agent/settings.json` as usual.

`pi-channels` needs no npm install (relative TS imports). Configure
`~/.pi/agent/channels.json`, then `/channel-setup` / `/channel-connect`.
