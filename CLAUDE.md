# Tempest

## Overview

Tempest is a macOS developer tool built on Electrobun and TypeScript.
Two-process architecture: Bun backend + React webview frontend, communicating via typed RPC.

## Tech Stack

- **Framework:** Electrobun (private fork, see below) — Bun + native WebView.
- **UI:** React 19 + Tailwind CSS 4 + Zustand
- **Terminal:** xterm.js 6 with WebGL renderer + Bun.Terminal PTY
- **Browser:** System webview (WKWebView on macOS) via `<electrobun-webview>`

## Forked Electrobun

The `electrobun` dependency in `package.json` is **not** the published
npm package. It's a tarball URL pointing at a release on
`MattFlower/electrobun` (branch `auto-mask-overlays`, local checkout
at `~/code/electrobun`). The fork is rebased on upstream `v1.18.1` and
adds two things Tempest relies on: an `auto-mask` attribute on
`<electrobun-webview>` for popups over native browser panes, and a
re-sync bugfix in `OverlaySyncController`.

Read `AI_DOCS/electrobun-fork.md` before changing anything that
touches `<electrobun-webview>`, the bun-side electrobun APIs, or the
native window chrome — and before answering questions about how the
electrobun dependency is wired. Cutting a new fork release uses the
runbook at `~/code/electrobun/RELEASING-TEMPEST-FORK.md`.

## Key Architectural Rules

1. **Terminal lifecycle:** Never unmount terminal components on tab switch. Use opacity-0 + pointer-events-none.
2. **PaneNode is immutable:** All tree operations return new trees.
3. **RPC hot path:** Terminal I/O uses fire-and-forget messages. Base64 encode PTY data. Sequence numbers for ordering.
4. **Microtask coalescing:** PTY output batched via queueMicrotask.

## Coding Agents

Tempest supports three terminal-hosted coding agents. Their integration depth differs because each CLI exposes different extension points.

| Capability | Claude | Pi | Codex |
| --- | --- | --- | --- |
| Launch via `+` menu / palette | Yes | Yes | Yes |
| Resume prior session on restart | PID file (`~/.claude/sessions/{pid}.json`) | Extension reports path via hook socket | fs watcher on `~/.codex/sessions/`, matched by cwd |
| History viewer (list / search / view) | Yes | Yes | Yes |
| AI Context in VCS (edits for a file) | Yes | Yes | Yes |
| Per-session MCP tool injection (`show_webpage`, `show_mermaid_diagram`, `show_markdown`) | Yes (`--mcp-config`) | — | Yes (`-c mcp_servers.tempest-webpage=…`, token via `TEMPEST_MCP_TOKEN` env) |
| Plan mode | Yes (`--permission-mode plan`) | — | **No** |
| Activity dots (Working / NeedsInput / Idle) | Yes, via hook events | Partial, via Pi extension | Yes, via hook events (`-c hooks=…`) |
| Permission-prompt integration | Yes | — | NeedsInput dot only (`PermissionRequest` hook) |
| Keychain env vars | — | Yes (`piEnvVarNames`) | Yes (`codexEnvVarNames`) |

Codex hooks and MCP are injected per invocation with `-c` overrides (`src/bun/hooks/codex-hook-config.ts`); Tempest never writes to `~/.codex/config.toml` or `~/.codex/hooks.json`. Codex skips hooks whose hash isn't trusted, so before each launch Tempest asks `codex app-server` (`hooks/list`) for the hashes of its own hooks and passes them back as `hooks.state.<key>.trusted_hash` in the same override. If that probe fails (older Codex), the tab launches without hooks and shows no activity dots.

Codex session-id resolution is best-effort: if two Codex tabs launch in the same cwd within the fs-watch debounce window, their assignments can swap. Session lookup prefers tabs that don't yet have a resolved id.

## Build

`bun run dev` builds the Tailwind CSS, then runs `bun x electrobun dev`. Requires Bun >= 1.3.11.

## Changelog

- Whenever making changes, add an appropriate entry in the "Unreleased" section of CHANGELOG.md.

## Releasing

Use the `/release` skill to cut a release. It handles changelog updates, tagging, pushing, and verifying the GitHub release.
