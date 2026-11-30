# Tempest

## Overview

Tempest is a macOS developer tool built on Electrobun and TypeScript.
Two-process architecture: Bun backend + React webview frontend, communicating via typed RPC.

## Tech Stack

- **Framework:** Electrobun 2.x (upstream, see below) — Bun + native WebView.
- **UI:** React 19 + Tailwind CSS 4 + Zustand
- **Terminal:** xterm.js 6 with WebGL renderer + Bun.Terminal PTY
- **Browser:** System webview (WKWebView on macOS) via `<electrobun-webview>`

## Electrobun 2.x

Tempest uses upstream `electrobun` from npm (no fork). In 2.x the npm
package is only a bootstrap: the SDK, CLI and runtime are downloaded by
its Hutch toolchain and projected into `.hutch/devkit/` (gitignored).
`electrobun/main` and `electrobun/view` resolve from there, not from
`node_modules` — `tsconfig.json` extends `.hutch/devkit/tsconfig.json`,
so run `bun x electrobun sync` after a fresh clone or an Electrobun bump
before type-checking. The app's bundled Bun runtime is pinned by the
Electrobun release, independent of the Bun you have installed.

Popups over native browser panes are handled by Tempest's own
`src/views/main/components/browser/auto-mask.ts`, built on the public
`masks` / `syncDimensions` / `togglePassthrough` webview API.

Read `AI_DOCS/electrobun.md` before changing anything that touches
`<electrobun-webview>`, the main-process Electrobun APIs, the build
config, or the native window chrome.

## Key Architectural Rules

1. **Terminal lifecycle:** Never unmount terminal components on tab switch. Use opacity-0 + pointer-events-none.
2. **PaneNode is immutable:** All tree operations return new trees.
3. **RPC hot path:** Terminal I/O uses fire-and-forget messages. Base64 encode PTY data. Sequence numbers for ordering.
4. **Microtask coalescing:** PTY output batched via queueMicrotask.
5. **Live sessions:** Terminals are hosted by `tempest-ptyd`, a detached daemon, so they outlive the app. Anything an agent is given an address for at spawn (PTY, hook socket, MCP URL and token) belongs to the daemon; the daemon relays and remembers but holds no Tempest logic. Never add a timer to the output path.

## Live Sessions

Quitting, crashing or updating Tempest leaves terminals and agents running; the next launch reattaches to the same processes and replays missed output. `PtyManager` (`src/bun/pty-manager.ts`) routes each terminal to `DaemonBackend` (`src/bun/pty-daemon-client.ts`, a client for the daemon in `src/daemon/`) or to the in-process `PtyHost` (`src/bun/pty-host.ts`) when the daemon is unavailable or `TEMPEST_NO_DAEMON=1`. The daemon lives in `~/.config/tempest/daemon/<channel>/` (channel = Electrobun `dev` / `canary` / `stable`), one per build of the daemon script, behind a `0600` socket and a token. After an update, daemons from earlier builds stay attach-only until their sessions end. Hooks, the MCP endpoint and agent-control records all go through the daemon so they survive a relaunch. Quit behaviour is the `sessionsOnQuit` setting (`keep` default); `tempest sessions list|stop` works while the app is closed.

Read `AI_DOCS/live-sessions.md` before changing the daemon, its protocol (part of which is frozen forever), `PtyManager`, terminal restore, hook or MCP injection, or the quit path.

## Coding Agents

Tempest supports four terminal-hosted coding agents. Their integration depth differs because each CLI exposes different extension points.

| Capability | Claude | Pi | Codex | Antigravity |
| --- | --- | --- | --- | --- |
| Launch via `+` menu / palette | Yes | Yes | Yes | Yes |
| Resume prior session on restart | PID file (`~/.claude/sessions/{pid}.json`) | Extension reports path via hook socket | fs watcher on `~/.codex/sessions/`, matched by cwd | Conversation id from hook payloads (`agy --conversation <id>`) |
| History viewer (list / search / view) | Yes | Yes | Yes | Yes |
| AI Context in VCS (edits for a file) | Yes | Yes | Yes | Yes |
| Per-session MCP tool injection (`show_webpage`, `show_mermaid_diagram`, `show_markdown`, plus agent-control tools) | Yes (`--mcp-config`, `0600` file) | — | Yes (`-c mcp_servers.tempest=…`, token via `TEMPEST_MCP_TOKEN` env, `tool_timeout_sec=360`) | Yes (`.agents/mcp_config.json` in a per-tab `--add-dir` directory) |
| Plan mode | Yes (`--permission-mode plan`) | — | **No** | — (agy has `--mode plan`; not wired) |
| Activity dots (NeedsInput / DoneUnseen / Working / Idle) | Yes, via hook events | Partial, via Pi extension (OSC 9/99 passthrough only) | Yes, via hook events (`-c hooks=…`) | Working / DoneUnseen / Idle via hook events (`.agents/hooks.json` in an `--add-dir` directory) |
| Permission-prompt integration | Yes | — | NeedsInput dot only (`PermissionRequest` hook) | — (agy has no permission hook) |
| Keychain env vars | — | Yes (`piEnvVarNames`) | Yes (`codexEnvVarNames`) | Yes (`antigravityEnvVarNames`) |
| Subscription quotas (footer widget) | Yes (OAuth usage API) | — | Yes (`codex app-server` `account/rateLimits/read`) | Yes (`agy --print "/usage" --output-format json`) |

Codex hooks and MCP are injected per invocation with `-c` overrides (`src/bun/hooks/codex-hook-config.ts`); Tempest never writes to `~/.codex/config.toml` or `~/.codex/hooks.json`. Codex skips hooks whose hash isn't trusted, so before each launch Tempest asks `codex app-server` (`hooks/list`) for the hashes of its own hooks and passes them back as `hooks.state.<key>.trusted_hash` in the same override. If that probe fails (older Codex), the tab launches without hooks and shows no activity dots.

Codex session-id resolution is best-effort: if two Codex tabs launch in the same cwd within the fs-watch debounce window, their assignments can swap. Session lookup prefers tabs that don't yet have a resolved id.

Codex zstd-compresses finished rollouts in place (`rollout-*.jsonl.zst`). All rollout readers go through `src/bun/history/codex-rollout-file.ts`, which handles both spellings; the live-session watcher deliberately ignores `.zst` files appearing (that is compression, not a new session).

Antigravity (`agy`) can't take hooks or MCP servers on the command line (`--settings` rejects both keys), but it reads `.agents/hooks.json` and `.agents/mcp_config.json` from every workspace directory, including ones added with `--add-dir`. Tempest writes both files into `$TMPDIR/tempest-agy/<workspace key>/` and passes that directory with `--add-dir` (`src/bun/hooks/antigravity-hook-config.ts`). agy sorts its workspace directories by path and treats the first as the agent's working directory, so the injected directory must sort after the real workspace; Tempest checks this and launches without hooks/MCP when it wouldn't. Hook commands start with `exec` so the hook's parent PID is agy's (agy runs them with `sh -c`), and `tempest-hook.ts … antigravity` prints the `{}` reply agy requires. PreToolUse is deliberately not hooked: its handlers must return a permission decision. agy transcripts carry no cwd. The history store takes the workspace from hook payloads (persisted in its cache) and falls back to the first `file://` URI in `~/.gemini/antigravity-cli/conversations/<id>.db`.

### Agent Control CLI (`tempest`)

Tempest exposes a local-only control API (`src/bun/control/`) over a `0600` Unix domain socket inside a verified `0700` directory (`~/.config/tempest/run/ctrl-<pid>.sock`) authenticated with a per-launch random bearer token stored in a `0600` discovery file (`~/.config/tempest/control-<pid>.json`), completely independent of Tempest Remote (`http-server.ts`). The bundled `tempest` CLI (`src/cli/`, built to `src/cli/dist/tempest-cli.js` and copied to `bun/tempest-cli.js` in packaged builds) is exposed on `PATH` inside every Tempest PTY via a managed shim at `~/.config/tempest/bin/tempest` that invokes Tempest's bundled Bun (`process.execPath`). Packaged builds also ship a relocatable launcher (`src/cli/tempest-launcher.sh`, copied to `bun/tempest`) that the Homebrew cask generated in `.github/workflows/release.yml` reaches through a shim its `postflight` writes into Homebrew's `bin`, so `tempest` works from terminals outside Tempest; the launcher path in `electrobun.config.ts` and the cask must stay in sync. The cask can't use a `binary` stanza: stable builds ship as Electrobun's self-extracting launcher `.app` (the real bundle is a `.tar.zst` unpacked in place on first launch), so nothing under `Contents/Resources/app/` exists at install time. The same applies to CI checks of the built `.app` in `build/`. Every PTY receives `TEMPEST_CONTROL_INFO`, `TEMPEST_TERMINAL_ID`, and `TEMPEST_WORKSPACE_*`; agent PTYs also receive `TEMPEST_AGENT_ID`, `TEMPEST_AGENT_KIND`, and `TEMPEST_PARENT_AGENT_ID` (explicitly cleared on non-agent PTYs so nested dev launches do not leak outer agent identity).

Same-user local processes with access to the `0600` discovery file (including shell tabs and agents) can invoke `tempest` (`tempest repo list`, `tempest workspace list|create`, `tempest agent launch|list|send|reply|read|inbox|wait|whoami`, `tempest --skill`). The same `ControlService` operations are also exposed as MCP tools (`list_repos`, `list_workspaces`, `create_workspace`, `launch_agent`, `list_agents`, `send_agent_message`, `reply_to_agent`, `read_agent_output`, `get_agent_messages`, `wait_for_agent`, `agent_whoami`, toggleable via `mcpTools.agentControl`) on Tempest's per-session `McpHttpServer` (`tempest`, `/mcp/{workspaceKey}/{agentId}`, authenticated with a per-session HMAC token bound to `(workspaceKey, agentId)`), so sandboxed agents (Codex, Antigravity) and Claude can discover and invoke agent control directly from their host process without hitting shell-sandbox `EPERM` blocks. MCP `send_agent_message` / `reply_to_agent` deliberately omit `raw` and `now` so MCP callers always use safe queueing and sanitization. Target-side control operations (`list`, `send`, `read`, `inbox`, `wait`) are restricted strictly to the four coding-agent tab kinds (`claude`, `codex`, `pi`, `antigravity`); targeting plain shell or editor tabs is refused with `403`. Note that because callers share the same-user trust boundary, a caller with CLI access can still pass `--raw --now`, and an agent with MCP access can launch sibling agents with the user's configured args. Backend-initiated agent launches spawn the PTY immediately via `SessionManager` (with the same hooks, MCP injection, keychain env vars, and optional `--model`/`--effort`/`--plan-mode`/initial prompt) and push an `openTerminalTab` RPC message so the webview adds a `prestarted` tab immutably and attaches via `attachTerminal` without losing early output or unmounting terminals. Two-way conversations attach sender headers, wake blocking `agent wait` callers with exit code `5` (`message`), and queue replies when the target is `working`, `needs_input`, or the user is actively typing / has an unsent draft in its terminal (`UserInputTracker`, ignoring terminal protocol sequences like focus/mouse/OSC) until the agent is `Idle` and the keyboard is quiet (unless `--now` is passed on the CLI). Every non-raw incoming message is also recorded verbatim in a bounded per-agent inbox (50 messages, queryable via `get_agent_messages` / `tempest agent inbox`), bracketed paste delivery scales the pre-Enter delay with message size so large pastes settle before `\r`, and `ControlService` pushes `agentInboxChanged` updates to the webview so `TerminalPane` (`AgentInboxBanner`) surfaces queued replies with View/Copy/Deliver now/Dismiss actions without stealing terminal focus. `agent wait` reports honest capability limits (`4` = `unsupported` for Pi or hookless Codex/Antigravity, and for `--for needs-input` on Antigravity; `--for message` and `--for exit` work on every agent).

## Build

`bun run dev` builds Tailwind CSS, the bundled `tempest` CLI, the `tempest-ptyd` daemon bundle, and the small macOS Objective-C attention helper dylib (`src/bun/native/macos-attention.m` → `src/bun/native/dist/libtempest-macos-attention.dylib`, providing clickable `UNUserNotificationCenter` notifications, Dock badge, and `NSSound` on top of Electrobun 2.x), then runs `bun x electrobun dev`. Requires Bun >= 1.4.5 and Xcode Command Line Tools (`clang`). `bun run typecheck` and `bun test` should both pass before committing.

## Changelog

- Whenever making changes, add an appropriate entry in the "Unreleased" section of CHANGELOG.md.

## Releasing

Use the `/release` skill to cut a release. It handles changelog updates, tagging, pushing, and verifying the GitHub release.
