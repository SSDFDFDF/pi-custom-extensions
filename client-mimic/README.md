# client-mimic

Make pi's outgoing provider requests look like another client — **OpenAI Codex
CLI** (`codex_cli_rs`), **Anthropic Claude Code** (`claude-cli` / `tengu`), or
an **Antigravity CLI-shaped profile** — so pi can talk to a self-hosted
gateway/relay that gates on a client fingerprint.

## What it does (and does not do)

- **Does:** rewrite outgoing HTTP headers (`before_provider_headers`), optionally
  patch top-level request-body fields (`before_provider_request`), and optionally
  swap/rewrite pi's system prompt per profile (`before_agent_start`).
- **Does not:** touch OAuth/login, TLS/JA3, or HTTP2 framing. Those transport-layer
  fingerprints are out of reach for an extension. If your gateway validates
  transport-level fingerprints, header rewriting alone will not satisfy it.

Intended for **interop with your own gateway**, not for evading a third-party
service's client checks.

## Architecture

Entry: `package.json` → `pi.extensions: ["./index.ts"]`. The root `index.ts`
contains the extension implementation.

```
index.ts                 # pi hooks + /mimic commands only
config.ts                # profiles, global template load/save, resolveTemplate
session-config.ts        # full per-Pi-conversation config snapshots + locked saves
codex-identity.ts         # Codex session/thread/window/turn + store + body inject
isolation.ts             # independent-identity policy published by session-rollover
claude-identity.ts        # Claude session v4 + device_id
claude-body.ts            # Claude metadata.user_id + billing system + beta merge
fs-util.ts               # atomic write + exclusive lockfile
ids.ts                   # shared UUID helpers
*.test.ts                # unit tests (node:test)
rewrite-service.test.mjs  # shared rewrite-service contract tests
headers.ts               # shared hook/wrapper header rewrite
provider-wrap.ts         # live per-request Claude wrapper options
system-prompt.ts         # neutral / file prompt modes
update.ts                # npm version refresh for an explicit session/defaults scope
prompts/
  codex.md
  claude-code.md
```

| module | responsibility |
|--------|----------------|
| `codex-identity.ts` | UUIDv7, tree resolve, window chain, locked store I/O, `ensureCodexIdentity` |
| `isolation.ts` | Independent-identity policy: reads session-rollover's switch (file + bus), tracks live toggles |
| `claude-identity.ts` / `claude-body.ts` | Claude session/device + body helpers |
| `fs-util.ts` | Atomic write + cross-process lock (`.lock` via `O_EXCL`) |
| `config.ts` | Profile schema, global default template, placeholder resolution |
| `session-config.ts` | Schema-v1 full config snapshots, one-time seeding, strict per-session locked I/O |
| `index.ts` | Wire `pi.on(...)` and commands only |

### Configuration and identity storage

| path | purpose |
|------|---------|
| `~/.pi/agent/client-mimic.config.json` | Global **template** for sessions without a snapshot; not the live config of existing sessions |
| `~/.pi/agent/client-mimic/session-configs/<sha256-of-Pi-session-ID>.json` | Full schema-v1 configuration snapshot for one Pi conversation; **unbounded, no automatic eviction** |
| `~/.pi/agent/client-mimic.sessions.json` | Pi session ID → unified conversation identities (Codex + Claude); bounded to the **200 most recently updated conversations** |

Each config snapshot contains `schemaVersion: 1`, `piSessionId`, `revision`, and
`config` (the entire `MimicConfig`, not a diff against the template). The filename
is the lowercase hex SHA-256 of the Pi session ID, not a raw ID or transcript
path. Config snapshots are independent of the bounded identity map: evicting an
identity record does **not** evict or reseed its configuration.

Config saves hold a strict **per-session exclusive lock** through reading the
latest snapshot, applying the change, and an **atomic temp-file + rename** write.
The global template has its own locked atomic saves. Identity writes use a
separate lock and merge only the current conversation record, so parallel
processes do not overwrite other conversations' mappings.

Codex and Claude runtime identities share one `CodexIdentityState` per
conversation (session/thread/window/turn/installation/deviceId/claudeSessionId).
Old files (`client-mimic.identity.json`, `client-mimic.device_id`,
`client-mimic.claude-sessions.json`, `client-mimic.installation_id`) are no
longer used, read, or migrated.

### Dev commands

```bash
cd ~/.pi/agent/extensions/client-mimic
npm install            # include dev dependencies; no native TS stripping required
npm test               # unit, hook integration and rewrite-service tests via jiti
npm run check          # syntax check all top-level TypeScript files
npm run test:service   # rewrite-service contract tests only
```

## Session isolation

Ordinary `/mimic use`, `on`/`off`, `prompt`, and `update` commands save only the
**current Pi conversation's snapshot**. Isolation covers **all config fields**:
`enabled`, `active`, every profile (including custom profiles), versions,
headers, `stripHeaders`, body patches/flags, `templateVars`, fallback and
per-profile prompts, and `wrapProviders`. They never rewrite the global template
or another conversation's config. The two reset commands have different meanings
(see below).

| lifecycle | configuration behavior |
|-----------|------------------------|
| First start of a conversation without a snapshot | Seed once from the current global template (built-ins if no template is available) |
| Reload, resume, or process startup with an existing snapshot | Restore the saved full snapshot; do not reapply current global defaults |
| Explicit `--mimic <profile>` at process startup | Temporarily select the startup conversation's profile in memory |
| `/reload`, `/new`, fork, or an in-process resume | Apply the session's saved or newly seeded selection |
| Fork into a new Pi conversation | Copy the parent's current snapshot **once** when available, otherwise seed from defaults; parent and child then evolve independently |
| Ordinary `/new` | Seed from current global defaults, not the previous conversation or its launch selection |

Only `/mimic defaults ...` explicitly edits globals, and those edits affect
**future, not already-snapshotted sessions**. An existing session adopts the
current template only when you request `/mimic reset-config`.

### Example: A uses Codex, B uses Claude

In two separate Pi conversations:

```text
# Conversation A
/mimic use codex

# Conversation B
/mimic use claude-code
/mimic prompt claude-code neutral
/mimic update claude-code
```

A remains Codex with A's own prompts and versions; B's changes do not touch A
or the global template. Reloading, resuming, or restarting either conversation
restores its own snapshot (unless a new explicit startup flag selects otherwise).
`/mimic reset-ids` in A resets only A; B remains unchanged. Setting
`/mimic defaults use claude-code` changes what a later `/new` seeds, not A or B.

The scope is the **whole Pi conversation**, not an OS terminal/tab, process,
or an individual branch within that conversation. Branch navigation in the same
Pi session shares the snapshot; `/fork` creates a different Pi session with an
independent copy. Opening the same Pi session ID in another process addresses
the same saved snapshot, not a separate terminal-local config.

## Profiles

Four built-in profiles (future-session `active` is selected in the global template):

| key           | client                          | notable behavior |
|---------------|---------------------------------|------------------|
| `codex`       | OpenAI Codex CLI (`codex_cli_rs`) | Full identity stack (below) + UA / originator / version / OpenAI-Beta |
| `codex-lite`  | Codex Responses Lite            | Codex identities + Lite request-body conversion |
| `claude-code` | Anthropic Claude Code           | CLI-shaped headers + Stainless set + body `metadata.user_id` + billing system blocks |
| `antigravity` | Antigravity CLI-shaped headers  | User-Agent and platform tokens only; no OAuth, Cloud Code Assist protocol or transport emulation |

The Antigravity profile replaces only the User-Agent. The template follows the
Linux x64 Antigravity CLI `1.5.23` release metadata and its UA formatter's
embedded changelist `1035033525`, with `consumer` as the configured auth-method
label. The template is for gateway compatibility testing. OAuth, Cloud Code
Assist, and model routing belong to the underlying provider.

### Codex identity model (aligned with openai/codex)

Modeled on codex-rs `AgentControl` + `AutoCompactWindowIds` + Responses client headers:

| id | meaning | stability |
|----|---------|-----------|
| `session_id` | Agent tree / cache key | Shared by root + child threads; used as `prompt_cache_key` |
| `thread_id` | One conversation/agent | Root: equals `session_id`. Child (fork/parentSession): **fresh UUIDv7**, separate from Pi's ID |
| `parent_thread_id` | Parent agent thread | Set only on children → header `x-codex-parent-thread-id` |
| `window_id` | Context window segment | Advances on pi `session_compact` |
| `first_window_id` / `previous_window_id` / `window_number` | Window chain | First fixed for thread life; previous set after compact |
| `turn_id` | One outbound LLM request | New UUIDv7 per provider call |
| `installation_id` | Managed client installation token | Conversation-local UUID, retained with its identity record; fresh on reset |

**Tree rules**

| event | session_id | thread_id | window |
|-------|------------|-----------|--------|
| First start of a root (startup/new) | fresh managed UUIDv7, separate from Pi's ID | = session_id | fresh chain `#0` |
| First start of a fork / parentSession child | **inherit parent** if its identity record exists | **fresh UUIDv7** | fresh chain for child |
| Resume / reload / restart with a retained record | restore from store | restore | **reuse** last chain (no new window) |
| `session_compact` | unchanged | unchanged | advance: prev←cur, new cur, number++ |
| `/mimic reset-ids` | fresh UUIDv7 | = new session_id; detach old parent | fresh chain `#0` |

#### Independent identities while session-rollover is enabled

A gateway that meters a conversation by the client session id charges every
inheriting child to its parent's quota, and a child rotation can drag the parent
along. When **session-rollover** is enabled, client-mimic therefore stops
inheriting: **every Pi conversation — root, fork, and subagent — owns a fully
independent root identity**. `session_id`, `thread_id`, `window_id`,
`installation_id`, `claude_session_id` and `device_id` are all fresh, and
`parent_thread_id` is never set, so no `x-codex-parent-thread-id` is sent.

The switch is read from two independent signals, because a subagent may run in
another process than the session that enabled it:

| signal | covers |
|--------|--------|
| `globalEnabled` in `session-rollover.config.json` | any process starting in this agent directory, with no event bus required |
| the `SESSION_LIMIT_TOGGLE` bus event | a conversation that was already running when the switch flipped |

Behavior details:

- Only **identity** changes. The profile, version pins, prompts, `wrapProviders`
  and the rest of the session configuration snapshot are untouched, and so is the
  parent's identity — a child can never rotate its parent.
- A conversation that already inherited detaches **exactly once**: on the next
  `session_start`, or immediately when the switch turns on while it is running.
  The replacement persists as a root, so later resumes restore it without
  rotating again.
- Turning the switch off never re-attaches anything. An independent root stays
  independent.
- Only the **global** switch enables this. `/rollover on` in one conversation is
  session-scoped. Switching it on does not detach an inherited identity, even
  in the current conversation.
- With the switch off, missing, or malformed, the historical parent inheritance
  above applies unchanged.

**Wire surface (codex and codex-lite profiles)**

Headers (defaults):

- `originator: codex_cli_rs`
- `User-Agent: codex_cli_rs/{version} ({os_type} {os_version}; {uname_arch}) {terminal}`
- `OpenAI-Beta: responses=experimental`
- `version: {version}`
- `session-id`, `thread-id`
- `x-codex-installation-id`, `x-codex-window-id`
- `x-codex-parent-thread-id` only when child (empty → header removed)

Body when `ensureCodexIdentity: true`:

- `prompt_cache_key` = managed `session_id` (overrides existing values)
- `metadata`: `session_id`, `thread_id`, `x-codex-installation-id`, `x-codex-window-id`,
  `first_window_id`, `previous_window_id` (if any), `window_number`, `turn_id`,
  optional `x-codex-parent-thread-id`

The `codex-lite` profile follows the current Codex Responses Lite contract used
by models such as `gpt-5.6-sol`. In addition to the Codex identity headers, it:

- sends `x-openai-internal-codex-responses-lite: true`
- moves top-level `tools` to a leading developer `additional_tools` input item
- moves top-level `instructions` to a developer input message when present
- removes `max_output_tokens`, forces `tool_choice: auto` and
  `parallel_tool_calls: false`
- sets `reasoning.context: all_turns`, defaults `text.verbosity` to `low`, and
  includes `reasoning.encrypted_content`
- writes current Codex identity fields to `client_metadata`

Do **not** force `stream` / `store` via `bodyPatch` — mismatches break pi response parsing.

### Claude Code identity model

Aligned with the locally captured Claude Code **2.1.198** beta/body profile;
the built-in `User-Agent` version tracks the npm-published CLI and currently
defaults to **2.1.335**. The beta set below is retained from that older capture
and has not been verified against the current CLI build. Unlike Codex, Claude uses
**one session_id (UUIDv4)** per conversation — no thread/window chain.

| id | shape | notes |
|----|-------|-------|
| `session_id` | **UUIDv4** | Header `X-Claude-Code-Session-Id` + `metadata.user_id.session_id`. Persisted in `client-mimic.sessions.json`. |
| `device_id` | 64 hex | 64 lowercase hex, generated per conversation or reset via `/mimic reset-ids`. |
| `account_uuid` | empty string by default | Real CLI fills from OAuth; we leave `""`. |
| `parent_session_id` | optional | Real CLI sets on teammate/sidechain; not emitted yet. |

**Default `anthropic-beta` (core set, merged with pi):**
`claude-code-20250219`, `interleaved-thinking-2025-05-14`,
`redact-thinking-2026-02-12`, `thinking-token-count-2026-05-13`,
`context-management-2025-06-27`, `prompt-caching-scope-2026-01-05`,
`mid-conversation-system-2026-04-07`, `effort-2025-11-24`.

Optional flags seen on the wire (`context-1m-…`, `advisor-tool-…`,
`advanced-tool-use-…`) can be appended in the intended session snapshot, or in
the global template for future sessions, if a gateway requires them.

Body helpers:

| flag | effect |
|------|--------|
| `ensureMetadataUserId` | Set Claude Code `metadata.user_id` JSON string using the current managed session/device IDs |
| `prependBillingSystem` | Prepend billing-header + Agent SDK identity system blocks when missing |

See [Claude Code gateways](#claude-code-gateways-triage--upgrade-playbook) for triage.

### Placeholders

Header values support placeholders resolved at request time:

| placeholder | value |
|-------------|-------|
| `{version}` | profile `version` (client version) |
| `{session_id}` | Codex tree root ID (shared by children), or Claude UUIDv4 for a Claude-shaped profile |
| `{thread_id}` | managed Codex thread ID (root: = session_id; child: fresh UUIDv7) |
| `{parent_thread_id}` | parent thread; empty on root (header omitted) |
| `{window_id}` | current context-window id (advances on compact) |
| `{first_window_id}` | first window in this thread's chain |
| `{previous_window_id}` | previous window after compact; empty before first compact |
| `{window_number}` | monotonic window index (0-based) |
| `{turn_id}` | per outbound request UUIDv7 |
| `{installation_id}` | conversation-local managed installation token |
| `{uuid}` | fresh random UUID per request |
| `{uuid_v7}` | fresh UUIDv7 per request |
| `{os}` / `{stainless_os}` | Stainless OS token: `Linux`, `MacOS`, `Windows` |
| `{arch}` / `{stainless_arch}` | Stainless arch: `x64`, `arm64`, `x32` |
| `{os_type}` | Codex OS type: `Linux`, `Mac OS`, `Windows` |
| `{os_version}` | kernel/OS version (`os.release()`) |
| `{uname_arch}` | uname machine: `x86_64`, `arm64`/`aarch64` |
| `{terminal}` | `TERM_PROGRAM`/`TERM`, else `unknown` |
| `{node_version}` | `process.version` |
| `{platform}` | raw `process.platform` |
| `{antigravity_os_type}` | `linux`, `macos`, `windows`, or `unknown` |
| `{antigravity_arch}` | `amd64`, `arm64`, `386`, otherwise raw Node architecture |
| other keys in `templateVars` | profile constants (override non-reserved built-ins) |

Managed identity placeholders are reserved: identity `templateVars` cannot
replace session/thread/window/turn/installation IDs or `{uuid}` / `{uuid_v7}`.
Managed identity headers/body fields also take precedence over hard-coded values,
not just after `reset-ids`; explicit `null` header deletions still apply.

A header value of `null` deletes the header. Empty resolved values also delete
(e.g. parent on root). `stripHeaders` removes pi headers case-insensitively
before profile headers apply; profile spelling wins on case collisions.

## Commands

All ordinary commands below address the **current session**:

```text
/mimic [status]          show session status/path + global default selection
/mimic on | off          session header/body master switch
/mimic use <profile>     select codex | codex-lite | claude-code | antigravity | off
/mimic ids               show current managed identities (both client families)
/mimic reset-config      copy the current global template into this session; keep IDs
/mimic reset-ids [id ...]   reset selected IDs only; preserve config/profile
/mimic list              list session profiles
/mimic show [profile]    print resolved session headers + IDs + body flags + prompt mode
/mimic prompt            show session system-prompt config (both levels)
/mimic prompt <off|neutral>   set this session's fallback prompt
/mimic prompt <profile> <inherit|off|neutral|file> [path]   set this session's profile prompt
/mimic update [name|all]  persist npm-backed versions in this session; Antigravity is manual
/mimic help
```

Explicit global-template commands:

```text
/mimic defaults [status|use <profile>|on|off|prompt ...|update [name|all]|reset]
```

`defaults prompt` uses the same prompt syntax, and `defaults update` the same
npm targets, but saves only the global template. `defaults reset` restores
built-in global defaults without changing any existing session's config or IDs.
Identity commands are session-only; there is no global `reset-ids`.

`--mimic` temporarily selects a profile for the startup conversation:

```bash
pi --mimic codex
```

`/mimic status` shows the temporary and saved selections. `/mimic use` and
`/mimic reset-config` clear the launch override after saving their changes.
`/mimic reset-ids` preserves the current launch override and saved profile.
Reloading or switching sessions also clears it.

Current-session mutations require Pi to be **idle with no queued messages**;
wait for any ongoing configuration/version update too. Updates are serialized
within an extension instance, and session saves use strict per-session locks.

### Reset configuration without changing identities

`/mimic reset-config` replaces **all current-session config fields** with a fresh
copy of the **current global template**, including its active selection, custom
profiles, versions, prompts, and wrapper settings. It keeps the current outbound
IDs. This is the explicit way to adopt changed defaults in an existing session;
`/reload` alone does not do so. The global template and other sessions are unchanged.

### Reset selected identities without changing mimic configuration

```text
/mimic reset-ids                    # rotate all managed IDs; preserve config/profile
/mimic reset-ids session_id         # rotate only one ID
/mimic reset-ids turn,device-id     # rotate several selected IDs
```

`reset-ids` changes only the selected client-mimic-managed identities in the
CURRENT Pi conversation. With no arguments it rotates all managed identities,
but it does **not** replace the session config, clear the active profile, clear
custom profiles, refresh versions, or change `--mimic`'s in-memory selection.
The global template, other sessions, Pi chat history, and Pi's own session UUID
remain untouched.

Supported names (hyphenated aliases are accepted): `all`, `session_id`,
`thread_id`, `parent_thread_id`, `window_id`, `first_window_id`,
`previous_window_id`, `window_number`, `turn_id`, `installation_id`,
`device_id`, and `claude_session_id`. The grouped aliases `window`, `session`,
`thread`, `turn`, `device`, and `claude` are also accepted. Multiple names may
be separated by spaces or commas.

The managed IDs are saved atomically and reused after reload/resume. For
example, resetting only `session_id` leaves `thread_id`, window IDs,
device/installation IDs, Claude's session ID, and the entire mimic config as
before. Resetting `parent_thread_id` or `previous_window_id` clears that value;
resetting `window` creates a fresh window chain.

### Identity behavior

`reset-ids` does not rewrite UUID strings in the transcript. Codex headers,
`prompt_cache_key`, Codex body identity, and Claude `metadata.user_id` use the
selected new values. Managed identity values continue to take precedence over
existing body fields and hard-coded managed identity headers. The command works
even while mimic is off; the new IDs take effect when a profile is active.

- Codex: selected `session_id` / `thread_id`, window-chain values,
  `turn_id`, and `installation_id` are regenerated as requested.
- Claude: `claude_session_id` and `device_id` are regenerated as requested.
- An ID omitted from the command is retained exactly.
- Resetting a child with `session_id`/`thread_id` selected detaches only values
  explicitly selected; no other session's mapping is changed.

**不会修改：** 全局 mimic 模板、其他会话的配置/身份、Pi 内部 session UUID、
会话文件名、聊天历史、全局 installation/device 文件、OAuth/API key 或真实 `account_uuid`。

## Version freshness

Versions checked on 2026-12-03:

| Component | Version | Source and refresh behavior |
|-----------|---------|-----------------------------|
| Codex CLI | `0.173.0` | npm latest tag for `@openai/codex`. `/mimic update` refreshes it. |
| Claude Code CLI | `2.1.335` | npm latest tag for `@anthropic-ai/claude-code`. `/mimic update` refreshes it. |
| Claude Code bundled Stainless | `0.128.0` | `X-Stainless-Package-Version` in the checksum-verified Linux x64 Claude Code `2.1.335` executable. The header value is pinned. |
| Standalone Anthropic JS SDK | `1.16.0` | npm latest tag for `@anthropic-ai/sdk`. The Claude Code profile uses the bundled version. |
| Antigravity CLI | `1.5.23`, `cl=1035033525` | Linux x64 CLI manifest and UA changelist from the checksum-verified executable. Update these together after verifying a release. |

Sources: [Codex npm manifest](https://registry.npmjs.org/@openai/codex/0.173.0),
[Claude Code Linux x64 npm manifest](https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/2.1.335),
[Anthropic SDK npm manifest](https://registry.npmjs.org/@anthropic-ai/sdk/1.16.0),
[Antigravity CLI Linux x64 manifest](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json).

## Auto-update from npm

`/mimic update` queries the npm registry `/latest` for npm-backed profiles
(`@openai/codex`, `@anthropic-ai/claude-code`) and refreshes `version` →
`{version}` in headers. These version changes are saved in the **current
session's full snapshot**, survive reload/resume/restart, and leave the global
template and other sessions untouched. Antigravity's CLI-shaped version/build
values are updated manually after verification. Existing session snapshots keep
their saved pins. `/mimic reset-ids` does not update versions or configuration;
use `/mimic update` when you want to refresh npm-backed versions.

```text
/mimic update
/mimic update codex
/mimic defaults update all   # global template only, for future sessions
```

The updater commits only fetched version fields into the latest locked config,
preserving unrelated concurrent edits; it skips a profile whose package/version
changed during the fetch. Registry failures retain that scope's existing version
and report an error. A `defaults update` does not refresh already-saved session
versions.

## Config

- Global template: `~/.pi/agent/client-mimic.config.json` (not git-tracked).
- Live session config: `~/.pi/agent/client-mimic/session-configs/<sha256-of-Pi-session-ID>.json`.
- Tracked example template: `config.example.json` in this directory.

The session file's `config` contains the same complete schema as the template;
it is wrapped in the schema-v1 snapshot envelope described under
[storage](#configuration-and-identity-storage). Header configs can contain
sensitive values, so they are kept in **external config files, not embedded in
the Pi transcript**. Treat both templates and snapshots as sensitive (writes
use mode `0600`); a hashed filename is not encryption. `/mimic show` displays
resolved headers, so avoid sharing its output if headers contain secrets.

Changing the global template manually affects future seeds only. To apply it to
an existing session, use `/mimic reset-config` (replaces all config, keeps IDs).
For manual session-file edits, preserve the envelope and full schema and stop
all processes owning that Pi conversation before editing; `/reload` then
restores the saved snapshot rather than copying globals.

### Portability and retention

These paths default to `~/.pi/agent`; config paths follow `PI_CODING_AGENT_DIR`
when set. Configuration belongs to the **Pi session ID**, not a terminal,
transcript filename/location, or branch position. To preserve settings on a new
machine/agent directory, transfer the matching snapshot (or the full
`client-mimic/session-configs/` directory) alongside the Pi conversation with the
**same Pi ID**. Transfer `client-mimic.sessions.json` too if you need the retained
outbound identity mapping. Copying only the transcript does not carry mimic
config: without a snapshot, the destination seeds from its own global template.
Copying the global template alone does not replace existing snapshots.

Snapshots have **no count limit or automatic eviction** and are not removed by
identity-store pruning. Back them up securely and manage their retention yourself.
A retained config does not guarantee retained IDs: identity mappings are bounded
to 200 conversations and can be regenerated after eviction. Prompt-file paths
are saved, not prompt-file contents; transfer referenced files as well and check
absolute paths on the destination. This extension repo backup alone contains
neither your local templates/snapshots nor identity map.

### bodyPatch safety

Default `bodyPatch: {}`. Do not force `stream`/`store` unless you know pi's
request mode and the provider accepts those fields.

Claude body fingerprints → use `ensureMetadataUserId` / `prependBillingSystem`.  
Codex body identity → use `ensureCodexIdentity` (default true on codex profiles).
Responses Lite body conversion → use `codexResponsesLite` (default true only on
the built-in `codex-lite` profile).

## System prompt

Two levels of `SystemPromptSpec`, both inside the **current session snapshot**:

- **Fallback** `systemPrompt` — used when a profile uses `inherit` or no profile
  is active (ships `neutral`). Schema/status output may call this level
  "global"; that means config-wide within this session, not the global template.
- **Per-profile** — ships `inherit` unless you set `file` / `off` / `neutral`.

`/mimic prompt ...` persists session settings; `/mimic defaults prompt ...`
changes only the template for future sessions. The fallback prompt is independent
of the header/body master switch: `/mimic off` does not turn it off. Use
`/mimic prompt off` to leave Pi's built-in prompt unchanged when no overriding
profile prompt applies.

| mode | effect |
|------|--------|
| `inherit` | (profile only) use this session's fallback |
| `off` | leave pi's built-in prompt |
| `neutral` | "kun / π" rewrite; keep tools/guidelines/skills/context |
| `file` | load the bundled or specified file; `apply`: `replace` (default) \| `prepend` \| `append` |

Use `{"mode":"file"}` without a path to load a prompt from the installed extension:
`codex` and `codex-lite` share `prompts/codex.md`; `claude-code` uses
`prompts/claude-code.md`. Other profiles require a path. An explicit path overrides
the bundled prompt and can be absolute or relative to `~/.pi/agent`. Run the
command again without a path to clear the override while keeping `apply`.
Only an omitted `file` selects the bundled prompt. An empty, whitespace-only or
non-string value leaves the original prompt unchanged and produces a warning.
Status marks a runtime-resolved path as `bundled`; the path is not saved.

```
/mimic prompt
/mimic prompt neutral
/mimic prompt codex file           # bundled prompt for this session
/mimic defaults prompt codex file  # bundled prompt for future sessions
/mimic prompt codex inherit
/mimic defaults prompt neutral   # future sessions only
```

## Caveats

- Header/body sets model real clients for **gateway checks**, not byte-perfect
  parity with official backends.
- Not mimicked: Codex ChatGPT account headers, full Claude beta/thinking matrix,
  tool naming quirks, TLS/HTTP2 fingerprints.
- Config saves read/modify/write the latest snapshot under a strict per-session
  lock. Invalid/unreadable snapshots are reported, not silently overwritten with
  globals on startup; header/body mimic is disabled if config initialization fails.
- Independent SDK runtimes with different Pi session IDs resolve their compaction
  services separately. `wrapProviders` changes the model registry for its runtime.
  When SDK hosts explicitly share a model registry, use the session-keyed
  rewrite service for compaction and keep `wrapProviders` empty.
- Identity writes merge only the current session record under a separate lock,
  so an old in-memory snapshot cannot roll back another conversation's reset.
  Lock timeouts skip lifecycle identity writes; an explicit reset's identity-save
  failure leaves IDs unchanged. Later reset stages can fail after IDs are saved.
- `wrapProviders` is for **Anthropic Messages** providers with a Claude-shaped
  profile only, not Codex providers. Wrappers use the public
  `@earendil-works/pi-ai/compat` entrypoint explicitly (also compatible with
  Pi's extension-loader aliases).
- The normal header/body hooks share a request snapshot with one Codex `turn_id`.
  Compaction and test probes capture their own snapshots.

## Rewrite service (for other extensions)

Pi's compaction and other out-of-band provider calls bypass the
`before_provider_headers` / `before_provider_request` hooks. To let those calls
carry the same client identity, this extension publishes a process-wide registry
of versioned services, indexed by the Pi session ID.

```ts
const KEY = Symbol.for("pi.client-mimic.rewrite-service-registry");
const registry = globalThis[KEY];
const published = registry instanceof Map
  ? registry.get(ctx.sessionManager.getSessionId())
  : undefined;
if (published?.version === 1) {
  const service = published.snapshot?.() ?? published;
  if (service.activeProfile()) {
    service.rewriteHeaders(headers, { provider, api, id });
    const { payload } = service.patchPayload(body, { provider, api, id });
  }
}
```

- The service shares header and body rewrite logic with ordinary requests.
- Call `rewriteHeaders` before `patchPayload` and reuse one snapshot for both.
- `session_shutdown` unpublishes only that instance's entry for the session.
- Missing, inactive, or incompatible entries mean the consumer uses its ordinary
  request path. Legacy clients can still read `pi.client-mimic.rewrite-service`.
  Session-aware clients use the keyed registry whenever it exists.
- `compact-model` uses the current session's entry for compaction and for its
  `/compact-model test` probe.

Tests: `npm run test:service` (jiti, no `--experimental-strip-types` needed).

## Future work (backlog)

Ordered by likely value. **Do not implement until a gateway or bug forces it.**

### Recent / in-progress changes

- Full session-config snapshots separate from the bounded identity store;
  ordinary commands persist session-only settings, explicit `defaults` edits globals
- Temporary startup flag, one-time fork copies, and restore on reload, resume, or startup
- `/mimic reset-config` adopts the global template while retaining IDs;
  `/mimic reset-ids` rotates selected IDs while preserving the session config
- `/mimic reset-ids` + `/mimic ids`; atomic session-local overrides for both clients
- Fresh wrapper options per call; off/profile changes no longer leave stale Claude IDs
- Ordinary `/new` creates a root instead of accidentally inheriting the previous session
- Hook integration tests for reset, persistence, isolation, error paths and custom profiles
- Cross-process lock + merge-on-write for the unified, bounded conversation identity map
- Claude body helpers extracted to `claude-body.ts`
- Shared `ids.ts` + `fs-util.ts`

### Medium priority (remaining)

1. **`originator` by entrypoint**  
   Real Codex uses `codex_cli_rs` / `codex-tui` / `codex_exec`. Today the profile
   hardcodes `codex_cli_rs`. Add a config/template switch if the gateway cares.

2. **Subagent marker header**  
   Emit a light marker for child threads only when a target gateway distinguishes them.

3. **Request-scoped `turn_id`**  
   Bind turn id once per logical provider request (headers + body) if hook order changes.

### Low priority

4. `/mimic tree` — print identity store parent/child chains for debugging.
5. Optional headers for `first_window_id` / `previous_window_id` (body already has them).
6. Richer `x-codex-turn-metadata` JSON blob (only if a gateway validates the full shape).
7. Live gateway smoke tests beyond mocked hooks/wrappers.

### Out of scope

- TLS/JA3, HTTP2 framing, OAuth account binding  
- Full multi-agent v2 / guardian protocol parity  
- Forcing Responses-only body fields that break pi streaming  

## Claude Code gateways: triage & upgrade playbook

Generic guide for gateways that gate on Claude Code fingerprints.
Header-only mimic is often not enough — many checks are **body-aware**.

### 1. Capture the real client

Point installed Claude Code at a local dump server and send one request:

```bash
claude -p "hi" --settings /tmp/claude-dump-settings.json --dangerously-skip-permissions
# settings.env:
#   ANTHROPIC_BASE_URL=http://127.0.0.1:<dump-port>
#   ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN = dummy
```

Typical wire shape:

| field | notes |
|-------|-------|
| `User-Agent` | `claude-cli/<ver> (external, cli)` |
| `x-app` | `cli` |
| `X-Claude-Code-Session-Id` | session UUID |
| `anthropic-beta` | includes `claude-code-20250219` (+ thinking/context flags) |
| `X-Stainless-Package-Version` | bundled SDK version, **not** CLI version |
| body `metadata.user_id` | JSON **string**: `device_id` / `account_uuid` / `session_id` |
| body `system[0]` | `x-anthropic-billing-header: cc_version=…; cc_entrypoint=cli;` |
| body `system[1]` | `You are a Claude agent, built on Anthropic's Claude Agent SDK.` |

### 2. Find what the gateway actually checks

A/B one field at a time. Common hard gates: non-empty Claude-shaped `system`,
`metadata.user_id`, `anthropic-beta`, `x-app` + CLI User-Agent.

### 3. How client-mimic covers it

| hook | does |
|------|------|
| `before_provider_headers` | UA / `x-app` / session / Stainless / merge `anthropic-beta` |
| `before_provider_request` | `ensureMetadataUserId`, `prependBillingSystem`, `bodyPatch` |
| `before_agent_start` | seed system prompt (`prompts/claude-code.md`) |

`prependBillingSystem` only skips when a **leading** system block *starts with*
`x-anthropic-billing-header:`. Do not put that literal in seed-prompt notes.

### 4. Config footguns

- Only explicit relative `systemPrompt.file` paths use the agent directory (`~/.pi/agent` by default).
- Two versions: CLI → `version` / `/mimic update`; Stainless → `templateVars.stainless_version` (manual).
- `anthropic-beta` is **merged** with pi’s betas (do not wipe thinking flags).
- Global template edits and `defaults update` do not affect an existing session
  on reload; change its snapshot or explicitly adopt defaults with `reset-config`.

### 5. Upgrade checklist

1. Capture one real request and diff against pi+mimic.
2. `/mimic update claude-code` persists this session's CLI `{version}`. Use
   `/mimic defaults update claude-code` separately for future sessions.
3. Update `templateVars.stainless_version` in the intended session config if
   the wire SDK version changed; append new required beta flags if needed.
   If editing the global template instead, explicitly `/mimic reset-config`
   afterward to adopt it (keeps IDs, replaces all current-session config).
4. Update `prompts/claude-code.md` if identity text changed; file contents are
   external to the snapshot.
5. After manual session-file edits, `/reload` or restart Pi and smoke the real
   gateway. Reload restores the session snapshot; it does not reapply globals
   or the launch flag.

### 6. Files

| path | role |
|------|------|
| `~/.pi/agent/client-mimic.config.json` | global template for future sessions |
| `~/.pi/agent/client-mimic/session-configs/<sha256-of-Pi-session-ID>.json` | full schema-v1 session config snapshot; no automatic eviction |
| `~/.pi/agent/client-mimic.sessions.json` | unified conversation identity map (Codex + Claude); bounded to 200 records |
| `extensions/client-mimic/config.example.json` | tracked template |
| `index.ts` / `config.ts` / `session-config.ts` / `codex-identity.ts` | hooks + global/session config + identity |
| `prompts/claude-code.md` / `prompts/codex.md` | seed system prompts |
| `~/.pi/agent/models.json` | provider endpoint / key |
