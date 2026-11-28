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

## Coding Agents

Tempest supports three terminal-hosted coding agents. Their integration depth differs because each CLI exposes different extension points.

| Capability | Claude | Pi | Codex |
| --- | --- | --- | --- |
| Launch via `+` menu / palette | Yes | Yes | Yes |
| Resume prior session on restart | PID file (`~/.claude/sessions/{pid}.json`) | Extension reports path via hook socket | fs watcher on `~/.codex/sessions/`, matched by cwd |
| History viewer (list / search / view) | Yes | Yes | Yes |
| AI Context in VCS (edits for a file) | Yes | Yes | Yes |
| Per-session MCP tool injection (`show_webpage`, `show_mermaid_diagram`, `show_markdown`) | Yes (`--mcp-config`) | — | **No** — not wired up. Tempest launches Codex with its global `~/.codex/config.toml`; newer Codex accepts per-invocation `-c key=value` overrides, which could carry this |
| Plan mode | Yes (`--permission-mode plan`) | — | **No** |
| Activity dots (Working / NeedsInput / Idle) | Yes, via hook events | Partial, via Pi extension | **No** — not wired up. Codex has since added a hooks API (`~/.codex/hooks.json`) that Tempest does not use yet |
| Permission-prompt integration | Yes | — | **No** |
| Keychain env vars | — | Yes (`piEnvVarNames`) | Yes (`codexEnvVarNames`) |

Codex session-id resolution is best-effort: if two Codex tabs launch in the same cwd within the fs-watch debounce window, their assignments can swap. Session lookup prefers tabs that don't yet have a resolved id.

Codex zstd-compresses finished rollouts in place (`rollout-*.jsonl.zst`). All rollout readers go through `src/bun/history/codex-rollout-file.ts`, which handles both spellings; the live-session watcher deliberately ignores `.zst` files appearing (that is compression, not a new session).

## Build

`bun run dev` builds the Tailwind CSS, then runs `bun x electrobun dev`. Requires Bun >= 1.4.5. `bun run typecheck` and `bun test` should both pass before committing.

## Changelog

- Whenever making changes, add an appropriate entry in the "Unreleased" section of CHANGELOG.md.

## Releasing

Use the `/release` skill to cut a release. It handles changelog updates, tagging, pushing, and verifying the GitHub release.
