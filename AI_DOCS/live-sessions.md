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
- One daemon per directory and build: an exclusive-create lock file holding
  the owner's pid. A lock whose owner is dead, or alive but not answering
  on the socket, is taken over.
- It exits 30 s after it has neither terminals nor a client, removing its
  files. `TEMPEST_NO_DAEMON=1` disables it.

## Protocol (`src/daemon/protocol.ts`)

Frames are `u32 length | u8 type | payload`. Control messages are JSON;
terminal bytes travel in binary frames (`FRAME_OUTPUT`, `FRAME_INPUT`,
`FRAME_REPLAY`), so there is no base64 on this hop. The first request must
be `hello` with the token from the info file.

**Frozen core.** The frame layout, `FRAME_JSON`, and the shapes of `hello`,
`list`, `kill` and `shutdown` never change. Any Tempest can list and stop
any daemon ever shipped (`tempest sessions` relies on this). Everything
else is governed by `PROTOCOL_VERSION`.

**Generations.** New terminals always go to the daemon of the app's own
build. On launch `PtyManager.adoptRunningTerminals` also connects to every
other `ptyd-*.json` in the channel directory; those daemons are
attach-only and exit when their last terminal does. A daemon whose
protocol differs stays connected but is only listable and stoppable
(`incompatibleTerminals`). Nothing is stopped by an update. When you change
the protocol incompatibly, bump `PROTOCOL_VERSION`; the build hash already
changes whenever the daemon's code does.

## Output path

`PtyHost` (`src/bun/pty-host.ts`) is the old in-process PTY code: it
coalesces reads in a microtask, numbers each chunk and keeps a 1 MB ring.
The daemon runs one; the app also has one as the fallback. In daemon mode
the daemon is the sequence authority and the app forwards each frame to the
webview as it arrives. There is no timer on the output path. A client that
falls 64 MB behind is dropped and re-attaches from the ring.

`PtyManager` (`src/bun/pty-manager.ts`) routes each terminal to a
`DaemonBackend` or the local `PtyHost`. `DaemonBackend` mirrors pid,
sequence, ring and exit code, so every `PtyManager` method except `create`
is synchronous. The child's environment is resolved in the app
(`buildEnv`) and sent whole; the daemon never adds its own.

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
agent; it numbers the event, keeps the last 200 per agent pid, and relays
it. On connect the app replays the journal through the normal hook handler
with `replayed = true`, which is how activity state is correct for sessions
that worked while Tempest was closed. `getActivityState` waits for that
replay. The app's own socket (`appSocketPath`) still serves in-process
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
- Keeping posts a notification with the count.
- Stop uses the daemon's `shutdown {killAll}`: hang up, wait 3 s, then
  SIGKILL each terminal's process group.
- `tempest sessions [list] | stop <id> | --all` talks to the daemons
  directly and works while the app is closed.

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
