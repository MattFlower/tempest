import { realpathSync, statSync } from "node:fs";

// Per-invocation Codex configuration: hooks + MCP server, supplied entirely
// through `codex -c key=value` overrides so Tempest never has to write to the
// user's global ~/.codex/config.toml or ~/.codex/hooks.json.
//
// Hooks: Codex skips any non-managed hook until its hash is recorded as
// trusted under `hooks.state.<key>.trusted_hash`. That state is normally
// persisted to ~/.codex/config.toml by the `/hooks` review UI, but Codex also
// honours it when it arrives in the same `-c` layer as the hooks. The key and
// hash are Codex internals, so rather than re-implementing the hash we ask
// Codex itself (`codex app-server` → `hooks/list`) what it computed for our
// hooks and echo that back. Only Tempest's own entries are trusted this way;
// `--dangerously-bypass-hook-trust` would also unlock every other unreviewed
// hook on the machine, so it is deliberately not used.

/** Codex hook event → the event type tempest-hook.ts reports on the socket. */
export const CODEX_HOOK_EVENTS: ReadonlyArray<readonly [string, string, string?]> = [
  // Third element is a matcher. SessionStart also fires for compact / clear /
  // fork; a mid-turn auto-compaction must not flip a working tab to Idle.
  ["SessionStart", "session_start", "^(startup|resume)$"],
  ["SessionEnd", "session_end"],
  ["UserPromptSubmit", "user_prompt"],
  ["PreToolUse", "pre_tool_use"],
  ["PermissionRequest", "permission_request"],
  // Fires once an approved tool finishes, which is the only signal that
  // moves a tab from NeedsInput back to Working after a permission prompt.
  ["PostToolUse", "post_tool_use"],
  // A denied tool emits no PostToolUse, but the model is always called again
  // afterwards, so this also clears NeedsInput.
  ["PreModelRequest", "model_request"],
  ["Stop", "stop"],
  // Esc-interrupt ends the turn without a Stop event.
  ["Interrupt", "stop"],
];

/** Env var the MCP bearer token is passed in, so it stays out of argv. */
export const CODEX_MCP_TOKEN_ENV = "TEMPEST_MCP_TOKEN";
export const CODEX_MCP_SERVER_NAME = "tempest";
/** Must exceed `wait_for_agent`'s 300s max timeout (Codex's default is 60s). */
export const CODEX_MCP_TOOL_TIMEOUT_SEC = 360;

const HOOK_TIMEOUT_SEC = 10;
// Codex clamps SessionEnd / Interrupt hook timeouts to 3s and warns above that.
const SHORT_TIMEOUT_EVENTS = new Set(["SessionEnd", "Interrupt"]);

/** key → trusted hash, as reported by `hooks/list`. */
export type CodexHookTrust = Record<string, string>;

export type CodexHookTrustResolver = (params: {
  codexPath: string;
  hooksToml: string;
  cwd: string;
  path?: string;
}) => Promise<CodexHookTrust | null>;

/** True when the user's own Codex args define hooks via `-c hooks…`. */
export function codexArgsOverrideHooks(args: readonly string[]): boolean {
  return args.some((arg, i) => {
    const value =
      arg === "-c" || arg === "--config"
        ? args[i + 1]
        : arg.startsWith("--config=")
          ? arg.slice("--config=".length)
          : undefined;
    return value !== undefined && /^hooks\s*[.=]/.test(value);
  });
}

/** TOML basic string. JSON string escapes are a subset of TOML's. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Inline-TOML value for `-c hooks=<value>`. `hookCommand` is the already
 * shell-safe `bun /path/tempest-hook.ts` prefix; each hook appends its event
 * type and the socket path. When `trust` is given, the matching
 * `state.<key>.trusted_hash` entries are included so Codex runs the hooks.
 */
export function buildCodexHooksToml(
  hookCommand: string,
  socketArg: string,
  trust?: CodexHookTrust,
): string {
  const entries = CODEX_HOOK_EVENTS.map(([codexEvent, eventType, matcher]) => {
    const command = `${hookCommand} ${eventType} ${socketArg}`;
    const timeout = SHORT_TIMEOUT_EVENTS.has(codexEvent) ? 3 : HOOK_TIMEOUT_SEC;
    const matcherToml = matcher ? `matcher=${tomlString(matcher)},` : "";
    return `${codexEvent}=[{${matcherToml}hooks=[{type="command",command=${tomlString(command)},timeout=${timeout}}]}]`;
  });

  if (trust && Object.keys(trust).length > 0) {
    const state = Object.entries(trust)
      .map(([key, hash]) => `${tomlString(key)}={trusted_hash=${tomlString(hash)}}`)
      .join(",");
    entries.push(`state={${state}}`);
  }

  return `{${entries.join(",")}}`;
}

/**
 * Inline-TOML value for `-c mcp_servers.tempest=<value>`: Tempest's
 * streamable-HTTP MCP server, authenticated with a bearer token read from
 * the CODEX_MCP_TOKEN_ENV environment variable.
 */
export function buildCodexMcpServerToml(
  mcpPort: number,
  workspaceKey: string,
  agentId?: string,
): string {
  const baseUrl = `http://127.0.0.1:${mcpPort}/mcp/${encodeURIComponent(workspaceKey)}`;
  const url = agentId ? `${baseUrl}/${encodeURIComponent(agentId)}` : baseUrl;
  return `{url=${tomlString(url)},bearer_token_env_var=${tomlString(CODEX_MCP_TOKEN_ENV)},tool_timeout_sec=${CODEX_MCP_TOOL_TIMEOUT_SEC}}`;
}

const PROBE_TIMEOUT_MS = 10_000;

/**
 * Ask Codex for the trust key + current hash of every hook defined by
 * `hooksToml` (i.e. the session-flags layer). Returns null when Codex is too
 * old to support hooks, the probe times out, or the answer does not cover
 * every hook we defined — callers then launch without hooks.
 */
export const probeCodexHookTrust: CodexHookTrustResolver = async (params) => {
  // The hashes only change with the Codex binary or the hook definitions, so
  // reuse them (and share one in-flight probe) across tab launches.
  let cacheKey: string;
  try {
    const real = realpathSync(params.codexPath);
    cacheKey = `${real}\0${statSync(real).mtimeMs}\0${params.hooksToml}`;
  } catch {
    return runCodexHookTrustProbe(params);
  }
  let pending = probeCache.get(cacheKey);
  if (!pending) {
    pending = runCodexHookTrustProbe(params);
    probeCache.set(cacheKey, pending);
    // Failures are not cached, so the next launch retries.
    void pending.then((trust) => {
      if (!trust) probeCache.delete(cacheKey);
    });
  }
  return pending;
};

const probeCache = new Map<string, Promise<CodexHookTrust | null>>();

const runCodexHookTrustProbe: CodexHookTrustResolver = async ({
  codexPath,
  hooksToml,
  cwd,
  path,
}) => {
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  const timer = setTimeout(() => proc?.kill(), PROBE_TIMEOUT_MS);
  try {
    proc = Bun.spawn({
      cmd: [codexPath, "app-server", "-c", `hooks=${hooksToml}`],
      cwd,
      env: { ...process.env, ...(path ? { PATH: path } : {}) },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });

    const stdin = proc.stdin as import("bun").FileSink;
    const send = (msg: unknown) => {
      stdin.write(JSON.stringify(msg) + "\n");
      stdin.flush();
    };
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "tempest", version: "0" } },
    });
    send({ jsonrpc: "2.0", method: "initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "hooks/list", params: { cwds: [cwd] } });

    const decoder = new TextDecoder();
    let buffer = "";
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id !== 2) continue;
        return parseHooksListTrust(msg);
      }
    }
    return null;
  } catch (err) {
    console.warn("[session] Codex hook trust probe failed:", err);
    return null;
  } finally {
    clearTimeout(timer);
    try {
      proc?.kill();
    } catch {
      // already exited
    }
  }
};

/** Extract key → hash for session-flag hooks from a `hooks/list` response. */
export function parseHooksListTrust(response: any): CodexHookTrust | null {
  const data = response?.result?.data;
  if (!Array.isArray(data)) return null;

  const trust: CodexHookTrust = {};
  for (const entry of data) {
    for (const hook of entry?.hooks ?? []) {
      if (hook?.source !== "sessionFlags") continue;
      if (typeof hook.key !== "string" || typeof hook.currentHash !== "string") continue;
      trust[hook.key] = hook.currentHash;
    }
  }

  // All-or-nothing: partial trust would leave tabs stuck in whatever state
  // the last trusted hook reported.
  return Object.keys(trust).length === CODEX_HOOK_EVENTS.length ? trust : null;
}
