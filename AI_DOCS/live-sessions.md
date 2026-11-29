# Live sessions (`tempest-ptyd`)

Terminals and agents keep running when Tempest quits, crashes or is
updated, and the next launch reattaches to the same processes. This is
different from the older restore (repaint saved scrollback, resume the
agent by session id), which is still the fallback whenever the process
itself is gone.

## The rule everything follows

Anything an agent is handed an address for at spawn time is owned by the
daemon that hosts it: its PTY, its hook socket, its MCP URL and token. The
daemon relays and remembers; it never interprets. All Tempest logic stays
in the app. A piece of state that must survive an app restart therefore
goes to the daemon, and it dies with the daemon, which is the lifetime of
the sessions it describes.

## Processes and files

`src/daemon/` is bundled to one file (`bun run build:daemon` →
`src/daemon/dist/tempest-ptyd.js`, copied to `bun/tempest-ptyd.js`) and run
with the app's bundled Bun. It must stay a single self-contained file with
no lazy imports: an app update replaces the bundle on disk while an older
daemon is still running from it.

The app starts it with `Bun.spawn(..., { detached: true })` and `unref()`
(`DaemonBackend.startDaemon`). It is not a launchd agent: a launchd-spawned
helper would be its own TCC "responsible process" and would leave a plist
behind.

```
~/.config/tempest/daemon/<channel>/
  ptyd-<build>.sock        control socket (0600, dir 0700)
  ptyd-<build>.hook.sock   hook socket agents report to
  ptyd-<build>.json        pid, protocol, token (0600)
  ptyd-<build>.lock        pid of the owner
  ptyd-<build>.log
```

- `<channel>` is Electrobun's `dev` / `canary` / `stable`, so a dev build
  and the installed app never share a daemon. `TEMPEST_CONFIG_DIR` moves
  the whole tree (tests, an isolated dev run).
- `<build>` is `p<protocol>-<sha256 of the daemon script>`
  (`computeDaemonBuild`). It names a daemon *generation*.
- Socket paths longer than `sun_path` allows fall back to
  `/tmp/tempest-<uid>/` (`daemonPaths`).
- One daemon per directory and build: a lock file holding the owner's pid,
  created by linking a finished file into place so it is never empty. A
  lock whose owner is dead, or alive but not answering on the socket, is
  taken over by renaming it aside, which only one contender can win. A
  daemon removes its files on exit only if the lock still names it.
- It exits 30 s after it has neither terminals nor a client, removing its
  files. `TEMPEST_NO_DAEMON=1` disables it.

## Protocol (`src/daemon/protocol.ts`)

Frames are `u32 length | u8 type | payload`. Control messages are JSON;
terminal bytes travel in binary frames (`FRAME_OUTPUT`, `FRAME_INPUT`,
`FRAME_REPLAY`), so there is no base64 on this hop. The first request must
be `hello` with the token from the info file.

**Frozen core.** Any Tempest can list and stop any daemon ever shipped
(`tempest sessions` relies on this), so these never change: the frame
layout and `FRAME_JSON`; the requests `hello`, `list`, `kill` and
`shutdown`; the response fields `ok`, `error`, `protocol`, `terminals` and
`remaining`; the descriptor fields `id`, `pid`, `startedAt` and
`meta.kind` / `meta.label` / `meta.workspacePath`; and the info file's
name, `pid`, `token` and `socketPath`. The full list is at the top of
`protocol.ts` and a test in `daemon.test.ts` pins it. Everything else is
governed by `PROTOCOL_VERSION`.

**Generations.** New terminals always go to the daemon of the app's own
build. On launch `PtyManager.adoptRunningTerminals` also connects to every
other `ptyd-*.json` in the channel directory; those daemons are
attach-only and exit when their last terminal does. A daemon whose
protocol differs stays connected but is only listable and stoppable
(`incompatibleTerminals`); the app says so in a notification at launch.
Nothing is stopped by an update. The build hash already changes whenever
the daemon's code does, so a `PROTOCOL_VERSION` bump is only for a change
an older daemon cannot be attached through.

**Avoid bumping `PROTOCOL_VERSION`.** Sessions in an incompatible daemon
cannot be reattached, get no hook replay and no MCP upstream, and their
saved tabs restore the old way: the agent's session is *resumed in a second
process* while the first still runs. Prefer additive changes (new ops, new
optional fields; unknown frame types and ops are already ignored or
refused cleanly). If a bump is unavoidable, handle those tabs first.

## Output path

`PtyHost` (`src/bun/pty-host.ts`) is the old in-process PTY code: it
coalesces reads in a microtask, numbers each chunk and keeps a 1 MB ring.
The daemon runs one; the app also has one as the fallback. In daemon mode
the app forwards each frame to the webview as it arrives. There is no
timer on the output path.

The daemon's sequence numbers are used only to tell whether a frame is
already covered by a replay. `DaemonBackend` numbers what it forwards
itself (`emitSeq`, always contiguous), because the webview's sequencer
stalls on a gap and a reconnect can skip output.

A response and the frames after it can arrive in one read, and an `await`
continuation runs only after the whole read has been processed. State that
later frames depend on (the mirror for a new terminal, a replay) is
therefore applied in the frame loop through `request(..., { apply })`,
never after the `await`.

**Losing the connection.** The daemon drops a client that falls 64 MB
behind. `DaemonBackend` then reconnects once without starting anything.
Terminals the daemon still holds carry on: if output was missed, the
webview gets a terminal reset followed by the daemon's ring. Terminals it
no longer holds, or all of them if it cannot be reached, are reported as
exited with code -1.

`PtyManager` (`src/bun/pty-manager.ts`) routes each terminal to a
`DaemonBackend` or the local `PtyHost`. `DaemonBackend` mirrors pid,
sequence, ring and exit code, so every `PtyManager` method except `create`
is synchronous. The child's environment is resolved in the app
(`buildEnv`) and sent whole; the daemon never adds its own.

`create` falls back to the in-process host only when the daemon cannot be
reached. If a spawn request was sent and its outcome is unknown, the app
reconnects and asks the daemon whether it holds the terminal
(`recoverSpawn`) before starting anything, so a command is not run twice.
After a daemon fails to start, another start is not attempted for a
minute, so only the first terminal waits for it.

`bun scripts/pty-bench.ts` compares the two paths (about 10–15 % lower
throughput and ~8 µs more per keystroke echo via the daemon when this was
written).

## Reattach

1. At startup `adoptRunningTerminals` connects without starting a daemon.
2. `enrichStateForWebview` sets `live: true` on saved tabs whose terminal
   is running. `fromNodeState` keeps that terminal id and sets `reattach`.
3. `TerminalPane` skips the saved scrollback and takes the existing
   prestarted-tab path (`attachTerminal`: replay bytes + sequence
   watermark, held frames released after). If the attach fails it falls
   back to the normal restore.
4. `attachTerminal` calls `syncAdopted` first, which fetches the daemon's
   ring into the mirror.
5. The webview reports restored terminal ids at once
   (`paneTreesRestored`), because restoring assigns new ids to tabs whose
   terminal was *not* running.
6. A running terminal that no tab refers to gets a new tab
   (`reopenUntabbedSessions`), so nothing runs out of sight.

No double start: the daemon refuses a `spawn` for an id it holds, and the
webview turns "already exists" into an attach.

**Replay fidelity.** A ring that has dropped its beginning no longer
contains the sequences that set the terminal's modes. `ModeTracker`
(`src/daemon/mode-tracker.ts`) scans output for the modes that matter
(alternate screen, bracketed paste, mouse, focus, cursor keys, kitty
keyboard) and the daemon prepends them to a truncated replay. If the
program was on the alternate screen and the pane size is unchanged, the
app resizes away and back to make it repaint. There is no terminal
emulator in the daemon.

## Hooks

Daemon-hosted agents are given `ptyd-<build>.hook.sock`
(`HookSettingsBuilder.socketPathProvider`). The daemon accepts each
connection whether or not an app is attached, so a hook never stalls its
agent; it numbers the event, keeps the last 200 per agent pid (4000 and
16 MB in total), and relays it. The numbering restarts with each daemon
process, so the client's watermark is kept per daemon identity. On connect the app replays the journal through the normal hook handler
with `replayed = true`, which is how activity state is correct for sessions
that worked while Tempest was closed. `getActivityState` waits for that
replay.

The journal covers the daemon's whole life, so a replay is mostly history
an earlier run of the app already showed. Each journaled event carries
`attended`: whether an app was receiving hook events when it happened, or
an app has since confirmed applying it (so each event is news once). The
app confirms with `hooksSeen` only after the replay has gone through the
hook handler (`ptyManager.confirmHooksSeen()` in `index.ts`), not when the
daemon sends it, so an app that dies during startup does not use up the
news. Replays after a reconnect are confirmed as they arrive.
`AttentionManager` applies attended history with `alreadySeen`, which
moves its state machine but raises nothing: a finished turn ends idle and a
permission prompt is not announced again. Unattended events are news, so a
turn that finished while Tempest was closed becomes "done, unseen". The
saved `unseenDone` markers are applied after the replay
(`restoreUnseenTerminals` waits for it). Replayed events all carry the
launch time, so the short-turn filter keeps them from posting banners.
Anything new that consumes hook events must make the same distinction.

Two things the journal alone cannot say are added to it:

- `historyLost` marks events of a process whose oldest events were evicted.
  The `user_prompt` that "activates" a session goes with them, so the app
  calls `assumeActivated` for such a process; otherwise a long turn would
  replay as idle. The flag outlives the process's last journaled event
  (another busy agent can push all of them out), and is dropped when the
  terminal exits.
- `hookNote` lets the app append an event of its own. It is used for
  `tempest_input_response`: the user answered a permission prompt, which
  Claude reports through no hook. Replayed, it closes the prompt that the
  preceding `permission_request` reopened. Add a note whenever the app
  changes hook-derived state from something that is not a hook. A note is
  sent only while connected; one lost to a dropped connection leaves the
  prompt showing until the agent's next hook.

The app's own socket (`appSocketPath`) still serves in-process
terminals. `tempest-hook.ts` exits immediately if its socket is missing.

The daemon is started at app launch (not on first terminal) so that the
hook socket and MCP address exist before any agent command line is built.

## MCP

`McpFrontDoor` (`src/daemon/mcp-front-door.ts`) listens on a loopback port
with a secret that last as long as the daemon. Agents get that port and a
token derived from that secret (`mcpConnectionForAgents`). The front door
checks the token for the route, then forwards the request to the app's
`McpHttpServer` with a token re-derived from the *app's* secret
(`mcpUpstream`), so each app launch keeps its own random port and token.
With no app attached, `tools/call` returns an ordinary tool error and
`initialize` / `tools/list` are answered from the last responses on that
route. This listener stays up while the app is closed.

## Agent control

`ControlService` mirrors each terminal's durable record (kind, label,
workspace, parent and sender links, inbox, queued messages) into the
terminal's daemon metadata (`persistTerminalRecord` → `setMeta`) and
rebuilds it at launch (`restoreTerminalRecord`). Blocking waits in flight
when the app goes away fail and the caller retries. The `tempest` CLI from
a surviving terminal fails immediately while the app is closed; after a
relaunch it finds the new app through `control.json`.

## Quitting

Electrobun's `quit()` exits natively without waiting for anything
asynchronous, so `before-quit` is declined once, `shutdown()` runs to
completion, and the quit is issued again (`quitTempest` / `finishQuit` in
`src/bun/index.ts`). All quit paths go through it.

- `sessionsOnQuit` (`keep` default, or `stop`; Settings → General) decides
  what plain Quit does. The app menu has "Quit and Keep Sessions Running"
  and "Quit and Stop All Sessions" (⌥⌘Q) regardless.
- Stopping asks first if an agent is working or a terminal has a command
  running (`countBusySessions`).
- In-process terminals (no daemon) cannot be kept. If any is busy, every
  quit asks first, whatever the setting, unless the window is already
  closed. When hosted and in-process sessions are both busy, the stop
  dialog says which ones "Keep Running" cannot keep.
- Keeping posts a notification with the count.
- Stop uses the daemon's `shutdown {killAll}`: hang up, wait 3 s, then
  SIGKILL each terminal's process group. The layout is flushed to disk
  before sessions are stopped.
- If the window is already closed (the quit came from closing it), the
  confirmation has no Cancel: there would be nothing to return to.
- Electrobun's updater asks for quit approval through the same
  `before-quit` event, which this handler declines once. Tempest does not
  use that updater; revisit the handler before adopting it.
- `tempest sessions [list] | stop <id> | --all` talks to the daemons
  directly and works while the app is closed.

## Building

`build:daemon` must run before `electrobun build`, which copies the bundle
into the app. `bun run dev` and `bun run build:release` do; the release
workflow lists its build steps one by one and has its own line for it.

## Testing without touching a real Tempest

`src/daemon/daemon.test.ts` starts real daemons against scratch
directories. For a GUI run beside another Tempest, set `TEMPEST_CONFIG_DIR`
to a short path (socket paths) and clear inherited `TEMPEST_*` variables;
that isolates config, state, the daemon directory and the hook socket.
Identify the dev app's processes by path before signalling anything: two
dev builds share the bundle name and identifier.

## Known gaps

- Pi has no MCP injection and reports activity through its extension; it
  survives and reattaches, with activity as partial as before.
- The PR channel socket (`tempest-channel.ts`) is still app-owned.
- A session whose workspace no longer exists cannot be given a tab; it is
  reported by notification and `tempest sessions`.
- Surviving a reboot is out of scope.
- If the daemon dies between building an agent's command line and spawning
  it, the agent runs in-process but was given the daemon's hook socket and
  MCP address, so it has no activity dots or Tempest tools.
- The seven-day cleanup of injected hook/MCP files is skipped while any
  session older than six days is running, since its agent may still read
  them. Hook commands point into the app bundle, so after an update old
  agents run the new `tempest-hook.ts`; keep its wire format compatible.
- Old `ptyd-*.log` files are not pruned.
