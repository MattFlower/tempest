import { createHash } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { AppConfig } from "../shared/ipc-types";
import {
  buildCodexHooksToml,
  buildCodexMcpServerToml,
  codexArgsOverrideHooks,
  CODEX_MCP_SERVER_NAME,
  CODEX_MCP_TOKEN_ENV,
  probeCodexHookTrust,
  type CodexHookTrustResolver,
} from "./hooks/codex-hook-config";
import {
  antigravityInjectionDir,
  buildAntigravityHooksJson,
  buildAntigravityMcpConfigJson,
  injectionSortsAfterWorkspace,
  writeAntigravityInjection,
} from "./hooks/antigravity-hook-config";
import { HookSettingsBuilder } from "./hooks/hook-settings-builder";
import { antigravityConversationExists } from "./history/antigravity-paths";
import type { KeychainClient } from "./keychain";

/** Key the MCP HTTP server uses to route a session's tool calls to its workspace. */
function mcpWorkspaceKey(workspacePath: string): string {
  return createHash("sha256").update(workspacePath).digest("hex").slice(0, 16);
}

/** POSIX single-quote escape so a string is safe to splice into a shell command. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export class SessionManager {
  private config: AppConfig;
  private cachedPATH: string;
  private keychain: KeychainClient | null;
  private codexHookTrustResolver: CodexHookTrustResolver;
  private antigravityInjectionRoot?: string;
  private antigravityConversationExists: (id: string) => Promise<boolean>;

  constructor(
    config: AppConfig,
    keychain: KeychainClient | null = null,
    codexHookTrustResolver: CodexHookTrustResolver = probeCodexHookTrust,
    antigravity: {
      /** Parent of the per-workspace `--add-dir` directories. Defaults to the system temp dir. */
      injectionRoot?: string;
      conversationExists?: (id: string) => Promise<boolean>;
    } = {},
  ) {
    this.config = config;
    this.keychain = keychain;
    this.codexHookTrustResolver = codexHookTrustResolver;
    this.antigravityInjectionRoot = antigravity.injectionRoot;
    this.antigravityConversationExists =
      antigravity.conversationExists ?? antigravityConversationExists;
    this.cachedPATH = this.captureLoginShellPATH();
  }

  updateConfig(config: AppConfig) {
    this.config = config;
  }

  async buildClaudeCommand(params: {
    workspacePath: string;
    resume: boolean;
    sessionId?: string;
    withHooks: boolean;
    withChannel?: boolean;
    withMcp?: boolean;
    mcpPort?: number;
    mcpToken?: string;
    workspaceName?: string;
    planMode?: boolean;
  }): Promise<{ command: string[]; settingsPath?: string }> {
    const claudePath = this.resolveBinary(
      "claude",
      this.config.claudePath,
    );

    const parts = [claudePath];

    if (params.resume && params.sessionId) {
      // Check if the session file still exists before attempting --resume
      if (await this.sessionExists(params.sessionId, params.workspacePath)) {
        parts.push("--resume", params.sessionId);
      } else {
        console.log(`[session] Session ${params.sessionId} not found, starting new session`);
        // Don't pass --resume — start fresh
      }
    } else if (params.resume) {
      parts.push("-c");
    }

    let settingsPath: string | undefined;

    if (params.withHooks) {
      const channelPath = params.withChannel
        ? HookSettingsBuilder.channelScriptPath
        : undefined;
      settingsPath = await HookSettingsBuilder.writeSettingsFile(
        HookSettingsBuilder.hookBinaryPath,
        HookSettingsBuilder.socketPath,
        channelPath,
        params.workspaceName,
        params.workspacePath,
      );
      parts.push("--settings", settingsPath);
    }

    if (params.withMcp && params.mcpPort && params.mcpToken) {
      const workspaceKey = mcpWorkspaceKey(params.workspacePath);
      const mcpConfigPath = await HookSettingsBuilder.writeMcpConfigFile(
        params.mcpPort,
        params.mcpToken,
        workspaceKey,
      );
      parts.push("--mcp-config", mcpConfigPath);
    }

    if (params.planMode) {
      parts.push("--permission-mode", "plan");
    }

    parts.push(...this.config.claudeArgs);

    // Wrap in login shell so .zshrc/.zprofile are sourced.
    // exec replaces the shell process with claude (no extra process).
    // Shell-quote all parts so user/config paths and args are not reinterpreted by zsh.
    const quoted = parts.map(shellQuote).join(" ");
    const command = ["/bin/zsh", "-lic", `exec ${quoted}`];

    return { command, settingsPath };
  }

  async buildClaudeBatchCommand(params: {
    workspacePath: string;
    prompt: string;
  }): Promise<{ command: string[] }> {
    const claudePath = this.resolveBinary("claude", this.config.claudePath);
    const parts = [claudePath, "-p", ...this.config.claudeArgs, params.prompt];
    const quoted = parts.map(shellQuote).join(" ");
    return { command: ["/bin/zsh", "-lic", `exec ${quoted}`] };
  }

  buildShellCommand(_params: {
    workspacePath: string;
  }): { command: string[] } {
    return { command: ["/bin/zsh", "-l"] };
  }

  async buildPiCommand(params: {
    workspacePath: string;
    sessionPath?: string;
    resume?: boolean;
  }): Promise<{ command: string[] }> {
    const piPath = this.resolveBinary("pi", this.config.piPath);
    const parts = [piPath, "-e", HookSettingsBuilder.piExtensionPath];

    if (params.sessionPath) {
      if (await Bun.file(params.sessionPath).exists()) {
        parts.push("--session", params.sessionPath);
      } else {
        console.log(
          `[session] Pi session ${params.sessionPath} not found, starting new session`,
        );
      }
    } else if (params.resume) {
      parts.push("--continue");
    }

    parts.push(...(this.config.piArgs ?? []));

    // Shell-quote everything: parts may include arbitrary user paths
    // (workspaces with spaces, session files, configured piArgs) that
    // would otherwise be reinterpreted by zsh -lic.
    const quoted = parts.map(shellQuote).join(" ");
    const envAssignments = [
      `TEMPEST_HOOK_SOCKET=${shellQuote(HookSettingsBuilder.socketPath)}`,
      ...(await this.buildAgentEnvAssignments("pi", this.config.piEnvVarNames ?? [])),
    ].join(" ");
    const command = ["/bin/zsh", "-lic", `${envAssignments} exec ${quoted}`];
    return { command };
  }

  async buildPiBatchCommand(params: {
    workspacePath: string;
    prompt: string;
  }): Promise<{ command: string[] }> {
    const piPath = this.resolveBinary("pi", this.config.piPath);
    const parts = [
      piPath,
      "-e",
      HookSettingsBuilder.piExtensionPath,
      "-p",
      ...(this.config.piArgs ?? []),
      params.prompt,
    ];
    const quoted = parts.map(shellQuote).join(" ");
    const envAssignments = [
      `TEMPEST_HOOK_SOCKET=${shellQuote(HookSettingsBuilder.socketPath)}`,
      ...(await this.buildAgentEnvAssignments("pi", this.config.piEnvVarNames ?? [])),
    ].join(" ");
    const command = ["/bin/zsh", "-lic", `${envAssignments} exec ${quoted}`];
    return { command };
  }

  /**
   * Hooks and the MCP server are passed as `-c` config overrides, so they
   * apply to this invocation only and the user's global ~/.codex/config.toml
   * and ~/.codex/hooks.json are never modified.
   */
  async buildCodexCommand(params: {
    workspacePath: string;
    sessionId?: string;
    resume?: boolean;
    withHooks?: boolean;
    withMcp?: boolean;
    mcpPort?: number;
    mcpToken?: string;
  }): Promise<{ command: string[] }> {
    const codexPath = this.resolveBinary("codex", this.config.codexPath);
    const parts: string[] = [codexPath];

    if (params.sessionId) {
      parts.push("resume", params.sessionId);
    } else if (params.resume) {
      parts.push("resume", "--last");
    }

    const wantsMcp = !!(params.withMcp && params.mcpPort && params.mcpToken);
    // A successful hook-trust probe is also the evidence that this Codex is
    // recent enough for the MCP override; without it, launch plain.
    const hooksToml =
      params.withHooks || wantsMcp
        ? await this.buildTrustedCodexHooksToml(codexPath, params.workspacePath)
        : undefined;

    if (params.withHooks && hooksToml) {
      if (codexArgsOverrideHooks(this.config.codexArgs ?? [])) {
        // The user's `-c hooks…` would change the hashes we just trusted, so
        // Codex would skip our hooks anyway.
        console.warn(
          "[session] codexArgs overrides Codex hooks; launching without Tempest hooks (no activity dots)",
        );
      } else {
        parts.push("-c", `hooks=${hooksToml}`);
      }
    }

    const assignments: string[] = [];
    if (wantsMcp && hooksToml && params.mcpPort && params.mcpToken) {
      const serverToml = buildCodexMcpServerToml(
        params.mcpPort,
        mcpWorkspaceKey(params.workspacePath),
      );
      parts.push("-c", `mcp_servers.${CODEX_MCP_SERVER_NAME}=${serverToml}`);
      // The token travels in the environment rather than in a -c value so it
      // doesn't sit in codex's argv for the life of the session.
      assignments.push(`${CODEX_MCP_TOKEN_ENV}=${shellQuote(params.mcpToken)}`);
    }

    // User args go last so their own -c overrides win over Tempest's.
    parts.push(...(this.config.codexArgs ?? []));

    const quoted = parts.map(shellQuote).join(" ");
    assignments.push(
      ...(await this.buildAgentEnvAssignments("codex", this.config.codexEnvVarNames ?? [])),
    );
    const prefix = assignments.length > 0 ? `${assignments.join(" ")} ` : "";
    const command = ["/bin/zsh", "-lic", `${prefix}exec ${quoted}`];
    return { command };
  }

  /**
   * Codex only runs hooks whose hash is recorded as trusted. Ask Codex for
   * the hashes of Tempest's hooks and include them in the same override.
   * Returns undefined (launch without hooks, so no activity dots) when the
   * installed Codex can't report them.
   */
  private async buildTrustedCodexHooksToml(
    codexPath: string,
    workspacePath: string,
  ): Promise<string | undefined> {
    const hookCommand = HookSettingsBuilder.hookBinaryPath;
    const socketArg = shellQuote(HookSettingsBuilder.socketPath);
    try {
      const trust = await this.codexHookTrustResolver({
        codexPath,
        hooksToml: buildCodexHooksToml(hookCommand, socketArg),
        cwd: workspacePath,
        path: this.cachedPATH,
      });
      if (!trust) {
        console.warn("[session] Codex did not report hook trust hashes; launching without hooks");
        return undefined;
      }
      return buildCodexHooksToml(hookCommand, socketArg, trust);
    } catch (err) {
      console.warn("[session] Codex hook trust lookup failed; launching without hooks:", err);
      return undefined;
    }
  }

  async buildCodexBatchCommand(params: {
    workspacePath: string;
    prompt: string;
  }): Promise<{ command: string[] }> {
    const codexPath = this.resolveBinary("codex", this.config.codexPath);
    const parts: string[] = [codexPath, "exec", ...(this.config.codexArgs ?? []), params.prompt];

    const quoted = parts.map(shellQuote).join(" ");
    const assignments = await this.buildAgentEnvAssignments(
      "codex",
      this.config.codexEnvVarNames ?? [],
    );
    const prefix = assignments.length > 0 ? `${assignments.join(" ")} ` : "";
    return { command: ["/bin/zsh", "-lic", `${prefix}exec ${quoted}`] };
  }

  /**
   * Hooks and the MCP server reach agy through a Tempest-owned directory
   * passed with `--add-dir` (see antigravity-hook-config.ts), so the user's
   * ~/.gemini/config and the repo's .agents/ are never modified.
   */
  async buildAntigravityCommand(params: {
    workspacePath: string;
    sessionId?: string;
    resume?: boolean;
    withHooks?: boolean;
    withMcp?: boolean;
    mcpPort?: number;
    mcpToken?: string;
  }): Promise<{ command: string[] }> {
    const agyPath = this.resolveBinary("agy", this.config.antigravityPath);
    const parts: string[] = [agyPath];

    if (params.sessionId) {
      if (await this.antigravityConversationExists(params.sessionId)) {
        parts.push("--conversation", params.sessionId);
      } else {
        console.log(
          `[session] Antigravity conversation ${params.sessionId} not found, starting new session`,
        );
      }
    } else if (params.resume) {
      parts.push("--continue");
    }

    const wantsMcp = !!(params.withMcp && params.mcpPort && params.mcpToken);
    if (params.withHooks || wantsMcp) {
      const workspaceKey = mcpWorkspaceKey(params.workspacePath);
      const injectionDir = antigravityInjectionDir(workspaceKey, this.antigravityInjectionRoot);
      if (!injectionSortsAfterWorkspace(injectionDir, params.workspacePath)) {
        // agy would adopt the injected directory as its working directory.
        console.warn(
          `[session] Antigravity hook directory ${injectionDir} sorts before workspace ${params.workspacePath}; launching without hooks or MCP tools`,
        );
      } else {
        try {
          await writeAntigravityInjection({
            injectionDir,
            hooksJson: params.withHooks
              ? buildAntigravityHooksJson(
                  HookSettingsBuilder.hookBinaryPath,
                  shellQuote(HookSettingsBuilder.socketPath),
                )
              : undefined,
            mcpConfigJson:
              wantsMcp && params.mcpPort && params.mcpToken
                ? buildAntigravityMcpConfigJson(params.mcpPort, params.mcpToken, workspaceKey)
                : undefined,
          });
          parts.push("--add-dir", injectionDir);
        } catch (err) {
          console.warn("[session] Failed to write Antigravity hook directory; launching without hooks:", err);
        }
      }
    }

    parts.push(...(this.config.antigravityArgs ?? []));

    const quoted = parts.map(shellQuote).join(" ");
    const assignments = await this.buildAgentEnvAssignments(
      "antigravity",
      this.config.antigravityEnvVarNames ?? [],
    );
    const prefix = assignments.length > 0 ? `${assignments.join(" ")} ` : "";
    return { command: ["/bin/zsh", "-lic", `${prefix}exec ${quoted}`] };
  }

  async buildAntigravityBatchCommand(params: {
    workspacePath: string;
    prompt: string;
  }): Promise<{ command: string[] }> {
    const agyPath = this.resolveBinary("agy", this.config.antigravityPath);
    const parts: string[] = [agyPath, "-p", ...(this.config.antigravityArgs ?? []), params.prompt];

    const quoted = parts.map(shellQuote).join(" ");
    const assignments = await this.buildAgentEnvAssignments(
      "antigravity",
      this.config.antigravityEnvVarNames ?? [],
    );
    const prefix = assignments.length > 0 ? `${assignments.join(" ")} ` : "";
    return { command: ["/bin/zsh", "-lic", `${prefix}exec ${quoted}`] };
  }

  /**
   * Resolve each configured env var name to a keychain value and return
   * shell-quoted `NAME='value'` fragments. Names that fail to resolve (missing
   * from keychain, or keychain unavailable) are skipped with a warning so a
   * partial config can't block the agent from launching entirely.
   */
  private async buildAgentEnvAssignments(
    agent: string,
    names: string[],
  ): Promise<string[]> {
    if (names.length === 0 || !this.keychain) return [];

    const assignments: string[] = [];
    for (const name of names) {
      try {
        const value = await this.keychain.getSecret(name);
        if (value === null) {
          console.warn(
            `[session] ${agent} env var ${name} not found in keychain, skipping`,
          );
          continue;
        }
        assignments.push(`${name}=${shellQuote(value)}`);
      } catch (err) {
        console.warn(`[session] Failed to read keychain for ${name}:`, err);
      }
    }
    return assignments;
  }

  /** Check if a Claude session JSONL file exists under ~/.claude/projects/ */
  private async sessionExists(sessionId: string, workspacePath: string): Promise<boolean> {
    const home = homedir();
    // Claude encodes workspace paths as directory names with / replaced by -
    const encodedPath = workspacePath.replace(/\//g, "-");
    const directPath = join(home, ".claude", "projects", encodedPath, `${sessionId}.jsonl`);

    if (await Bun.file(directPath).exists()) return true;

    // Fallback: glob across all project directories
    const glob = new Bun.Glob(`*/${sessionId}.jsonl`);
    const projectsDir = join(home, ".claude", "projects");
    if (!existsSync(projectsDir)) return false;

    try {
      for await (const _ of glob.scan({ cwd: projectsDir, onlyFiles: true })) {
        return true;
      }
    } catch {
      return false;
    }

    return false;
  }

  private resolveBinary(name: string, configuredPath?: string): string {
    if (configuredPath) {
      try {
        accessSync(configuredPath, constants.X_OK);
        return configuredPath;
      } catch {
        throw new Error(
          `Configured path '${configuredPath}' for '${name}' is not executable`,
        );
      }
    }

    const dirs = this.cachedPATH.split(":");
    for (const dir of dirs) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not found in this directory, continue
      }
    }

    throw new Error(`'${name}' not found in PATH`);
  }

  private captureLoginShellPATH(): string {
    const fallback = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

    try {
      const result = Bun.spawnSync({
        cmd: ["/bin/zsh", "-l", "-c", "echo $PATH"],
        stdout: "pipe",
        stderr: "ignore",
      });

      const output = result.stdout.toString().trim();
      if (!output) return this.appendAdditionalPaths(fallback);
      return this.appendAdditionalPaths(output);
    } catch {
      return this.appendAdditionalPaths(fallback);
    }
  }

  private appendAdditionalPaths(shellPATH: string): string {
    const home = homedir();
    const additional = [
      join(home, ".local/bin"),
      join(home, ".cargo/bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ];

    const existing = new Set(shellPATH.split(":"));
    const missing = additional.filter((p) => !existing.has(p));

    if (missing.length > 0) {
      return shellPATH + ":" + missing.join(":");
    }
    return shellPATH;
  }
}
