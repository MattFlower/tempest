import { chmod, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Per-session Antigravity (`agy`) configuration: hooks + MCP server.
//
// agy has no flag that takes hooks or MCP servers directly (`--settings`
// rejects both keys), but it reads `.agents/hooks.json` and
// `.agents/mcp_config.json` from every workspace directory, including ones
// added with `--add-dir`. Tempest therefore writes those two files into a
// directory it owns and passes that directory with `--add-dir`, so the
// user's ~/.gemini/config/ and the repository's own .agents/ are never
// touched.
//
// Catch: agy sorts its workspace directories by path and treats the first
// one as the agent's working directory. The injected directory must sort
// after the real workspace or the agent would start in Tempest's directory
// instead. It lives under the system temp dir (/var/folders/…), which sorts
// after /Users, /Volumes, /opt, /private, /tmp, … — and callers check
// `injectionSortsAfterWorkspace` before using it, launching without hooks
// when it would not.

/** agy hook event → the event type tempest-hook.ts reports on the socket. */
export const ANTIGRAVITY_HOOK_EVENTS: ReadonlyArray<readonly [string, string]> = [
  ["SessionStart", "session_start"],
  // Fires before every model call. It is the only "the agent is busy"
  // signal: agy has no prompt-submit event, and PreToolUse is deliberately
  // not used because its handlers must return a permission decision.
  ["PreInvocation", "user_prompt"],
  // Fires when the execution loop ends: normal completion, error, or Esc.
  ["Stop", "stop"],
];

/** Marker tempest-hook.ts uses to print agy's required `{}` reply. */
export const ANTIGRAVITY_HOOK_AGENT = "antigravity";

export const ANTIGRAVITY_MCP_SERVER_NAME = "tempest";
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const HOOK_TIMEOUT_SEC = 10;

/**
 * hooks.json content. `hookCommand` is the already shell-safe
 * `bun /path/tempest-hook.ts` prefix. `exec` keeps the hook's parent PID
 * equal to agy's (agy runs hooks with `sh -c`), which is how Tempest maps
 * the event back to a terminal.
 */
export function buildAntigravityHooksJson(hookCommand: string, socketArg: string): string {
  const handlers: Record<string, unknown> = {};
  for (const [agyEvent, eventType] of ANTIGRAVITY_HOOK_EVENTS) {
    handlers[agyEvent] = [
      {
        type: "command",
        command: `exec ${hookCommand} ${eventType} ${socketArg} ${ANTIGRAVITY_HOOK_AGENT}`,
        timeout: HOOK_TIMEOUT_SEC,
      },
    ];
  }
  return JSON.stringify({ tempest: handlers }, null, 2);
}

/** mcp_config.json content: Tempest's streamable-HTTP MCP server. */
export function buildAntigravityMcpConfigJson(
  mcpPort: number,
  mcpToken: string,
  workspaceKey: string,
  agentId?: string,
): string {
  const baseUrl = `http://127.0.0.1:${mcpPort}/mcp/${encodeURIComponent(workspaceKey)}`;
  const url = agentId ? `${baseUrl}/${encodeURIComponent(agentId)}` : baseUrl;
  return JSON.stringify(
    {
      mcpServers: {
        [ANTIGRAVITY_MCP_SERVER_NAME]: {
          url,
          headers: { Authorization: `Bearer ${mcpToken}` },
        },
      },
    },
    null,
    2,
  );
}

/** Directory passed to `agy --add-dir` for one workspace (or one agent tab when agentId is given). */
export function antigravityInjectionDir(
  workspaceKey: string,
  root: string = tmpdir(),
  agentId?: string,
): string {
  if (agentId !== undefined) {
    if (!SAFE_AGENT_ID_RE.test(agentId)) {
      throw new Error(`Invalid Antigravity agentId for injection directory: ${agentId}`);
    }
    return join(root, "tempest-agy", workspaceKey, agentId);
  }
  return join(root, "tempest-agy", workspaceKey);
}

/**
 * Remove stale per-tab Antigravity injection directories older than 7 days so
 * `$TMPDIR/tempest-agy/` does not accumulate bearer tokens indefinitely.
 */
export async function cleanupStaleAntigravityInjectionDirs(
  root: string = tmpdir(),
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
): Promise<void> {
  const baseDir = join(root, "tempest-agy");
  let wsEntries: string[];
  try {
    wsEntries = await readdir(baseDir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const wsKey of wsEntries) {
    const wsDir = join(baseDir, wsKey);
    let subEntries: string[];
    try {
      subEntries = await readdir(wsDir);
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (sub === ".agents") continue;
      const tabDir = join(wsDir, sub);
      try {
        const s = await stat(tabDir);
        if (s.isDirectory() && now - s.mtimeMs > maxAgeMs) {
          await rm(tabDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore race
      }
    }
  }
}

function pathVariants(path: string): string[] {
  try {
    const real = realpathSync(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

/**
 * True when every spelling of `injectionDir` (as given and
 * symlink-resolved) sorts after every spelling of `workspacePath`, so agy
 * keeps the workspace as its working directory. agy sorts paths
 * byte-wise; plain string comparison matches that for ASCII paths.
 */
export function injectionSortsAfterWorkspace(injectionDir: string, workspacePath: string): boolean {
  const injected = pathVariants(injectionDir);
  const workspace = pathVariants(workspacePath);
  return injected.every((i) => workspace.every((w) => i > w));
}

/**
 * Write `.agents/hooks.json` and/or `.agents/mcp_config.json` under
 * `injectionDir`. Files that are not requested are written as empty
 * configs so a stale file from an earlier launch can't linger. The MCP
 * config holds a bearer token, so the directory is private to the user.
 */
export async function writeAntigravityInjection(params: {
  injectionDir: string;
  hooksJson?: string;
  mcpConfigJson?: string;
}): Promise<void> {
  const agentsDir = join(params.injectionDir, ".agents");
  await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  await chmod(params.injectionDir, 0o700);
  await chmod(agentsDir, 0o700);
  await writeFile(join(agentsDir, "hooks.json"), params.hooksJson ?? "{}", { mode: 0o600 });
  await writeFile(
    join(agentsDir, "mcp_config.json"),
    params.mcpConfigJson ?? JSON.stringify({ mcpServers: {} }),
    { mode: 0o600 },
  );
}
