# Tempest

![Tempest workspace: Monaco editor with LSP diagnostics, a Claude Code tab streaming a response, and the Workspaces sidebar](website/static/hero-workspace.webp)

A native macOS workspace for developers working alongside AI coding agents. Tempest puts your terminal, editor, browser, language servers, and Git/Jujutsu tools in a single window -- and treats Claude, Codex, Pi, and Antigravity as first-class tabs with session resume, activity indicators, history search, and inline diff context. Built with [Electrobun](https://electrobun.dev/) (Bun + native WebView).

## Install

### Homebrew (recommended)

```bash
brew tap MattFlower/recipes
brew install --cask tempest
```

### Manual download

Grab the latest `Tempest.dmg` or `Tempest.zip` from the [GitHub Releases](https://github.com/MattFlower/tempest/releases) page.

## Features

### Coding agents

![Three agents -- Claude, Codex, and Pi -- running side by side as Tempest tabs](website/static/agents-three-up.webp)

- **Four agents, one window** -- Claude Code, OpenAI Codex, Pi, and Google Antigravity (`agy`) all run as native tabs. Launch from the `+` menu, command palette, or split toolbar.
- **Auto-resume** -- Tempest reattaches each agent to its prior session on restart (PID/hook for Claude, session-id watcher for Codex, hook socket for Pi, conversation id from hooks for Antigravity).
- **Activity & attention indicators** -- Per-tab and per-workspace dots distinguish *Needs Input* (red), *Done unseen* (blue), *Working* (green), and *Idle* (grey), rolling up with priority Needs Input > Done unseen > Working > Idle. A cross-workspace **Attention** sidebar (`⌘⇧A` cycles to the next waiting agent), clickable macOS notifications, optional sound, Dock badge count, per-workspace mute, and a top-toolbar silence toggle surface waiting agents without spam (Claude and Codex support all states; Antigravity supports Working and Done unseen only; Pi and plain shells pass through raw OSC 9/99 notifications).
- **Chat history viewer** -- List, full-text search (ripgrep), and view past sessions across Claude / Codex / Pi / Antigravity. "Resume in new tab" relaunches any session in place.

![Chat history viewer searching past sessions across Claude, Codex, and Pi](website/static/history-viewer.webp)

- **AI Context in VCS** -- Diff panel shows which agent edited each file and why, fanned out across all three providers.
- **Plan mode + permission prompts** for Claude; per-session MCP injection (`show_webpage`, `show_mermaid_diagram`, `show_markdown`) lets agents render visuals into a side pane.
- **Agent control CLI (`tempest`)** -- On `PATH` inside every Tempest terminal with no setup. Lets agents (and scripts) create workspaces, launch Claude/Codex/Pi/Antigravity tabs (with `--model`, `--effort`, and Claude `--plan-mode`), exchange two-way messages (`send` / `reply`), wait for completion or questions (`wait`), and read output (`read`) over a local-only `0600` Unix socket. Run `tempest --skill` for the agent-readable manual.

### Editor with managed LSP

![Monaco editor with an LSP hover popup and the footer LSP popover listing running language servers](website/static/lsp-popover.webp)

- **Monaco + Vim bindings** with workspace-relative path headers and persistent state.
- **Auto-installed language servers for 14+ languages** -- TypeScript/JavaScript, Python, HTML/CSS/JSON, Bash, YAML, Dockerfile, Rust, Lua, C/C++, Markdown, Go, and Java. Tempest installs them on first open into `~/.config/tempest/lsp/` and shows install progress in the footer.
- **Full LSP feature set** -- hover, go-to-definition, find references, diagnostics, rename, completions, signature help, inlay hints, code actions, and document symbols. Vim bindings (`gd`, `gr`, `K`, `gO`, `gK`, `]d`/`[d`, `<leader>cr`, `<leader>ca`) ship out of the box.
- **Per-repo LSP toggle** in repository settings; global toggle in Settings → LSP.

### Workspace tools

![Terminal pane on the left with a URL opened as a Browser pane on the right via Cmd+click](website/static/terminal-browser-split.webp)

- **Terminal** -- xterm.js with WebGL rendering, backed by Bun.Terminal PTY. Cmd+click URLs to open them in a side Browser pane.
- **Browser** -- Tabbed system WKWebView with bookmarks, zoom shortcuts, and split-with-terminal layouts.
- **Markdown viewer** -- Live-rendered with Mermaid diagram support and Cmd+F find-in-page.

![Markdown viewer rendering a design doc with a Mermaid sequence diagram next to a Claude conversation](website/static/markdown-mermaid.webp)

- **Find in Files** -- `Cmd+Shift+F` opens a ripgrep-backed modal with regex/case toggles. Enter jumps to the match.

![Find in Files modal showing ripgrep-backed search results across the workspace](website/static/find-in-files.webp)

- **Run pane** -- Dockable bottom pane for long-running scripts. Each script runs in its own PTY-backed tab with Restart/Stop controls; stays alive across workspace switches.

![Dockable Run pane with multiple script tabs running with Restart and Stop controls](website/static/run-page.webp)

- **Custom scripts + auto-detected `package.json` and `pom.xml` scripts** runnable from the green-arrow menu (modal or Run pane).

### Git, Jujutsu, and PRs

![VCS view with the Pull / Push / Merge / Rebase toolbar over a unified diff](website/static/vcs-toolbar.webp)

- **VCS view** for both Git and Jujutsu -- diffs, status, staging, file scoping, and `Cmd+R` refresh.
- **Pull / Push / Merge / Rebase toolbar** with searchable branch dropdowns and remote pickers.
- **Revert changes** from the Files sidebar context menu.
- **PR monitor** -- track, review, and open pull requests directly in the workspace.

### Workspaces and sessions

- **Workspace-per-task** -- Each workspace has its own terminals, browser tabs, agents, and sessions. Create, archive, and switch with persistent state.
- **Session restore** -- Tempest reopens exactly where you left off, including terminal scrollback (stored per-terminal under `~/.config/tempest/scrollback/`).

### Productivity

- **Command palette** -- `Cmd+Shift+P` for commands, `Cmd+P` for files. Arrow keys target left/right pane.
- **Reassignable keybindings** -- Settings → Keybindings rebinds anything, including chord sequences (`⌘K ⌘S`).

![Settings -> Keybindings dialog with a binding being captured as a chord and a conflict warning](website/static/keybindings-editor.webp)

- **Help → Keymap** lists every shortcut with a filter input.
- **Footer status row** for LSP server health (restart/stop, stderr tail) and token usage.
- **Remote control server** -- Optional HTTP server with bearer token auth, web dashboard, and QR code for mobile access.

## Building Locally

### Prerequisites

- macOS
- [Bun](https://bun.sh/) >= 1.4.5

### Setup

```sh
# Install dependencies
bun install

# Start in development mode
bun run dev
```

### Common Commands

| Command | Description |
|---|---|
| `bun run dev` | Build CSS + CLI and start the app in dev mode |
| `bun run build:release` | Build a release (stable) bundle |
| `bun run build:css` | Rebuild Tailwind CSS only |
| `bun run build:cli` | Rebuild the bundled `tempest` CLI only |
| `bun run typecheck` | Sync Electrobun devkit and run TypeScript type-check |
| `bun test` | Run tests |

### Agent Control CLI (`tempest`)

Inside any Tempest terminal (or any same-user local process with access to `~/.config/tempest/control.json`), `tempest` is automatically on `PATH` (via `~/.config/tempest/bin/tempest`, backed by Tempest's bundled Bun runtime) and inherits the current workspace and agent context from `TEMPEST_*` environment variables. Homebrew installs also link `tempest` into Homebrew's `bin`, so it is available from any other terminal while Tempest is running (there it has no `TEMPEST_*` context, so pass the workspace or agent explicitly). It talks only to a local `0600` Unix socket inside `~/.config/tempest/run/` authenticated with a per-launch bearer token (independent of Tempest Remote). The same agent-control operations (`launch_agent`, `reply_to_agent`, `send_agent_message`, `wait_for_agent`, `read_agent_output`, `get_agent_messages`, `list_agents`, `agent_whoami`, `list_repos`, `list_workspaces`, `create_workspace`) are also exposed as MCP tools on Tempest's per-session MCP server for Claude, Codex, and Antigravity (toggleable in Settings → MCP Tools), so sandboxed agents can coordinate without shell permissions. Incoming replies automatically queue while the target agent is working, waiting for approval, or while you are actively typing in its terminal, and every message is also stored verbatim in a retrievable per-agent inbox (`tempest agent inbox` / `get_agent_messages`). Only coding-agent tabs (`claude`, `codex`, `pi`, `antigravity`) can be targeted — attempts to read, send to, or wait on plain shell or editor tabs are refused with `403`.

```sh
# Launch Codex in the current workspace, wait for it to finish, read output, follow up
ID=$(tempest agent launch codex "Review the diff in src/auth.ts" --model gpt-5 --effort high --json | jq -r .agent.id)
tempest agent wait "$ID" --timeout 300
tempest agent read "$ID" --lines 80
tempest agent send "$ID" "Also check error handling"

# Create a sibling workspace and launch Claude in plan mode
tempest workspace create auth-refactor --branch main --agent claude --plan-mode --prompt "Design OAuth refresh"

# Two-way conversations: workers can reply to their launcher/sender with:
tempest agent reply "Should we keep backward compatibility with v1 tokens?"

# Print the agent-readable manual (commands, exit codes, and per-agent hook coverage)
tempest --skill
```

## Architecture

Two-process model:

- **Bun process** (`src/bun/`) -- Backend: PTY management, session state, file I/O, git operations, RPC handlers
- **React webview** (`src/views/main/`) -- Frontend: UI components, state management (Zustand), terminal/browser/editor rendering

The processes communicate over Electrobun's typed RPC bridge.

## Tech Stack

- Electrobun 1.16.0
- React 19
- Tailwind CSS 4
- Zustand
- xterm.js 6
- Monaco Editor
