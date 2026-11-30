import { chmod, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOOK_SOCKET, TEMPEST_DIR } from "../config/paths";

const SHELL_SAFE_TOKEN = /^[a-zA-Z0-9_@%+=:,./-]+$/;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function shellEscapeIfNeeded(value: string): string {
  return SHELL_SAFE_TOKEN.test(value) ? value : shellQuote(value);
}

function normalizeHookCommand(hookBinaryPath: string): string {
  const trimmed = hookBinaryPath.trim();
  if (!trimmed.startsWith("bun ")) return trimmed;

  const scriptPath = stripMatchingQuotes(trimmed.slice(4));
  return `bun ${shellEscapeIfNeeded(scriptPath)}`;
}

export class HookSettingsBuilder {
  static buildSettingsJSON(
    hookBinaryPath: string,
    socketPath: string,
    channelScriptPath?: string,
    workspaceName?: string,
    channelWorkspaceKey?: string,
  ): string {
    const hookCommand = normalizeHookCommand(hookBinaryPath);
    const cmd = (eventType: string) =>
      `${hookCommand} ${eventType} ${shellEscapeIfNeeded(socketPath)}`;

    const entry = (eventType: string, matcher = "") => ({
      matcher,
      hooks: [{ type: "command", command: cmd(eventType) }],
    });

    const settings: Record<string, unknown> = {
      hooks: {
        SessionStart: [entry("session_start")],
        SessionEnd: [entry("session_end")],
        UserPromptSubmit: [entry("user_prompt")],
        PreToolUse: [entry("pre_tool_use")],
        Stop: [entry("stop")],
        Notification: [
          entry("idle_prompt", "idle_prompt"),
          entry("permission_prompt", "permission_prompt"),
        ],
        PermissionRequest: [entry("permission_request")],
      },
    };

    // Add channel MCP server config when requested
    if (channelScriptPath) {
      settings.mcpServers = {
        "tempest-pr": {
          command: "bun",
          args: [channelScriptPath],
          env: {
            TEMPEST_SOCKET_PATH: socketPath,
            ...((channelWorkspaceKey ?? workspaceName)
              ? { TEMPEST_WORKSPACE: channelWorkspaceKey ?? workspaceName }
              : {}),
          },
        },
      };
    }

    return JSON.stringify(settings, null, 2);
  }

  static async writeSettingsFile(
    hookBinaryPath: string,
    socketPath: string,
    channelScriptPath?: string,
    workspaceName?: string,
    channelWorkspaceKey?: string,
    settingsDir?: string,
  ): Promise<string> {
    const json = this.buildSettingsJSON(
      hookBinaryPath,
      socketPath,
      channelScriptPath,
      workspaceName,
      channelWorkspaceKey,
    );
    const dir = settingsDir ?? TEMPEST_DIR;
    await mkdir(dir, { recursive: true });

    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(json);
    const hash = hasher.digest("hex").slice(0, 12);
    const path = join(dir, `settings-${hash}.json`);

    const file = Bun.file(path);
    if (!(await file.exists())) {
      await Bun.write(path, json);
    }

    return path;
  }

  /** Write a private `0600` MCP config file for use with `claude --mcp-config`. */
  static async writeMcpConfigFile(
    mcpPort: number,
    mcpToken: string,
    workspaceKey: string,
    settingsDir?: string,
    agentId?: string,
  ): Promise<string> {
    const baseUrl = `http://127.0.0.1:${mcpPort}/mcp/${encodeURIComponent(workspaceKey)}`;
    const url = agentId ? `${baseUrl}/${encodeURIComponent(agentId)}` : baseUrl;
    const config = {
      mcpServers: {
        tempest: {
          type: "http",
          url,
          headers: {
            Authorization: `Bearer ${mcpToken}`,
          },
        },
      },
    };

    const json = JSON.stringify(config, null, 2);
    const dir = settingsDir ?? TEMPEST_DIR;
    await mkdir(dir, { recursive: true });

    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(json);
    const hash = hasher.digest("hex").slice(0, 12);
    const path = join(dir, `mcp-${hash}.json`);

    // Always write atomically with 0600 permissions so the bearer token is
    // never world-readable (and tighten any pre-existing file with matching hash).
    const tmpPath = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmpPath, json, { mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, path);

    return path;
  }

  /** Remove legacy UUID-named settings files and stale hash-based settings/MCP files. */
  static async cleanupStaleSettingsFiles(dir: string = TEMPEST_DIR): Promise<void> {
    const uuidPattern = /^settings-[0-9a-f]{8}-[0-9a-f]{4}-/;
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

    for (const pattern of ["settings-*.json", "mcp-*.json"]) {
      const glob = new Bun.Glob(pattern);
      for await (const name of glob.scan({ cwd: dir, onlyFiles: true })) {
        const fullPath = join(dir, name);

        // Always remove old UUID-based files (legacy cleanup)
        if (uuidPattern.test(name)) {
          try { await unlink(fullPath); } catch {}
          continue;
        }

        // For hash-based files, remove if older than 7 days
        try {
          const s = await stat(fullPath);
          if (Date.now() - s.mtimeMs > sevenDaysMs) {
            await unlink(fullPath);
          }
        } catch {}
      }
    }
  }

  // Resolve the tempest-hook script path relative to this file.
  // In production, this will be bundled in the app's Resources directory.
  static get hookBinaryPath(): string {
    return `bun ${shellEscapeIfNeeded(join(import.meta.dir, "tempest-hook.ts"))}`;
  }

  static get channelScriptPath(): string {
    return join(import.meta.dir, "tempest-channel.ts");
  }

  static get piExtensionPath(): string {
    return join(import.meta.dir, "pi-tempest-extension.ts");
  }

  /**
   * Set by the app when terminals are hosted by tempest-ptyd: agents then
   * report to the daemon's hook socket, which outlives the app. Returning
   * null falls back to the app's own socket.
   */
  static socketPathProvider: (() => string | null) | null = null;

  static get socketPath(): string {
    const provided = HookSettingsBuilder.socketPathProvider?.();
    if (provided) return provided;
    return HookSettingsBuilder.appSocketPath;
  }

  /** The socket the app itself listens on (in-process terminals, and agents started before the daemon existed). */
  static get appSocketPath(): string {
    // A Tempest pointed at its own config dir (tests, a dev build run beside
    // the installed app) must not take over the shared hook socket.
    if (process.env.TEMPEST_CONFIG_DIR) return HOOK_SOCKET;
    return `/tmp/tempest-${process.getuid?.() ?? 501}.sock`;
  }

}
