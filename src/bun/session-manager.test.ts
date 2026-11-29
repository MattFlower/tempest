import { afterAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../shared/ipc-types";
import { buildCodexHooksToml } from "./hooks/codex-hook-config";
import { HookSettingsBuilder } from "./hooks/hook-settings-builder";
import { SessionManager } from "./session-manager";

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

const tmpRoot = join("/tmp", `tempest-session-manager-test-${Date.now()}`);

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("SessionManager.buildPiCommand", () => {
  it("quotes env, extension path, session path, and pi args safely", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const sessionPath = join(tmpRoot, "pi session O'Brien.jsonl");
    writeFileSync(sessionPath, "[]\n");

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      piPath: "/bin/echo",
      piArgs: ["--flag", "value with spaces", "--name=O'Brien"],
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildPiCommand({
      workspacePath: tmpRoot,
      sessionPath,
    });

    expect(command[0]).toBe("/bin/zsh");
    expect(command[1]).toBe("-lic");

    const cmd = command[2]!;
    expect(cmd).toContain(
      `TEMPEST_HOOK_SOCKET=${shellQuote(HookSettingsBuilder.socketPath)}`,
    );
    expect(cmd).toContain(`exec ${shellQuote("/bin/echo")}`);
    expect(cmd).toContain(shellQuote("-e"));
    expect(cmd).toContain(shellQuote(HookSettingsBuilder.piExtensionPath));
    expect(cmd).toContain(shellQuote("--session"));
    expect(cmd).toContain(shellQuote(sessionPath));
    expect(cmd).toContain(shellQuote("--flag"));
    expect(cmd).toContain(shellQuote("value with spaces"));
    expect(cmd).toContain(shellQuote("--name=O'Brien"));
  });

  it("injects configured Pi env vars from the keychain before exec", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      piPath: "/bin/echo",
      piEnvVarNames: ["OPENAI_API_KEY", "MISSING_VAR", "ANTHROPIC_API_KEY"],
    };

    const fakeKeychain = {
      setSecret: async () => {},
      deleteSecret: async () => {},
      getSecret: async (name: string) => {
        if (name === "OPENAI_API_KEY") return "sk-test-O'Brien";
        if (name === "ANTHROPIC_API_KEY") return "ant-key";
        return null;
      },
    };

    const manager = new SessionManager(config, fakeKeychain);
    const { command } = await manager.buildPiCommand({
      workspacePath: tmpRoot,
    });

    const cmd = command[2]!;
    expect(cmd).toContain(`OPENAI_API_KEY=${shellQuote("sk-test-O'Brien")}`);
    expect(cmd).toContain(`ANTHROPIC_API_KEY=${shellQuote("ant-key")}`);
    // Missing var should simply be absent, not crash the launch.
    expect(cmd).not.toContain("MISSING_VAR=");
    // Assignments come before exec so the child process inherits them.
    expect(cmd.indexOf("OPENAI_API_KEY=")).toBeLessThan(cmd.indexOf("exec "));
  });

  it("omits --session when the saved Pi session file does not exist", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      piPath: "/bin/echo",
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildPiCommand({
      workspacePath: tmpRoot,
      sessionPath: join(tmpRoot, "missing-session.jsonl"),
    });

    const cmd = command[2]!;
    expect(cmd).not.toContain(shellQuote("--session"));
  });
});

describe("SessionManager.buildCodexCommand", () => {
  it("shell-quotes codex binary path and args, no session id", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      codexPath: "/bin/echo",
      codexArgs: ["--model", "gpt-5", "--name=O'Brien"],
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
    });

    expect(command[0]).toBe("/bin/zsh");
    expect(command[1]).toBe("-lic");

    const cmd = command[2]!;
    expect(cmd).toContain(`exec ${shellQuote("/bin/echo")}`);
    expect(cmd).toContain(shellQuote("--model"));
    expect(cmd).toContain(shellQuote("gpt-5"));
    expect(cmd).toContain(shellQuote("--name=O'Brien"));
    expect(cmd).not.toContain(shellQuote("resume"));
  });

  it("adds `resume <sessionId>` before user args when sessionId is provided", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      codexPath: "/bin/echo",
      codexArgs: ["--flag"],
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
      sessionId: "abc-123-xyz",
    });

    const cmd = command[2]!;
    const resumeIdx = cmd.indexOf(shellQuote("resume"));
    const idIdx = cmd.indexOf(shellQuote("abc-123-xyz"));
    const flagIdx = cmd.indexOf(shellQuote("--flag"));
    expect(resumeIdx).toBeGreaterThan(0);
    expect(idIdx).toBeGreaterThan(resumeIdx);
    expect(flagIdx).toBeGreaterThan(idIdx);
  });

  it("passes trusted hooks as a -c override when Codex reports their hashes", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      codexPath: "/bin/echo",
      codexArgs: ["--flag"],
    };

    const probed: Array<{ codexPath: string; hooksToml: string; cwd: string }> = [];
    const manager = new SessionManager(config, null, async (params) => {
      probed.push(params);
      return { "/<session-flags>/config.toml:stop:0:0": "sha256:feed" };
    });
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
      sessionId: "abc-123",
      withHooks: true,
    });

    expect(probed).toHaveLength(1);
    expect(probed[0]!.codexPath).toBe("/bin/echo");
    expect(probed[0]!.cwd).toBe(tmpRoot);
    // The probe sees the hooks without any trust state.
    expect(probed[0]!.hooksToml).not.toContain("trusted_hash");

    const cmd = command[2]!;
    const expected = buildCodexHooksToml(
      HookSettingsBuilder.hookBinaryPath,
      shellQuote(HookSettingsBuilder.socketPath),
      { "/<session-flags>/config.toml:stop:0:0": "sha256:feed" },
    );
    expect(cmd).toContain(`${shellQuote("-c")} ${shellQuote(`hooks=${expected}`)}`);
    expect(expected).toContain("tempest-hook.ts");
    expect(expected).toContain('trusted_hash="sha256:feed"');
    // After `resume <id>`, before user args.
    expect(cmd.indexOf(shellQuote("abc-123"))).toBeLessThan(cmd.indexOf("hooks="));
    expect(cmd.indexOf("hooks=")).toBeLessThan(cmd.indexOf(shellQuote("--flag")));
    // Never bypass trust wholesale.
    expect(cmd).not.toContain("dangerously-bypass-hook-trust");
  });

  it("launches without hooks when Codex cannot report trust hashes", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      codexPath: "/bin/echo",
    };

    for (const resolver of [
      async () => null,
      async () => {
        throw new Error("boom");
      },
    ]) {
      const manager = new SessionManager(config, null, resolver);
      const { command } = await manager.buildCodexCommand({
        workspacePath: tmpRoot,
        withHooks: true,
      });
      expect(command[2]!).toBe(`exec ${shellQuote("/bin/echo")}`);
    }
  });

  it("does not probe or add hooks unless withHooks is set", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    let probes = 0;
    const manager = new SessionManager(
      { workspaceRoot: tmpRoot, claudeArgs: [], codexPath: "/bin/echo" },
      null,
      async () => {
        probes++;
        return null;
      },
    );
    const { command } = await manager.buildCodexCommand({ workspacePath: tmpRoot });

    expect(probes).toBe(0);
    expect(command[2]!).not.toContain("hooks=");
  });

  it("injects the Tempest MCP server per invocation with the token in the environment", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const manager = new SessionManager(
      { workspaceRoot: tmpRoot, claudeArgs: [], codexPath: "/bin/echo" },
      null,
      async () => ({ k: "sha256:1" }),
    );
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
      withMcp: true,
      mcpPort: 4242,
      mcpToken: "s3cr3t-token",
    });

    const cmd = command[2]!;
    const workspaceKey = createHash("sha256").update(tmpRoot).digest("hex").slice(0, 16);
    expect(cmd).toContain(
      shellQuote(
        `mcp_servers.tempest={url="http://127.0.0.1:4242/mcp/${workspaceKey}",bearer_token_env_var="TEMPEST_MCP_TOKEN",tool_timeout_sec=360}`,
      ),
    );
    expect(cmd.startsWith(`TEMPEST_MCP_TOKEN=${shellQuote("s3cr3t-token")} exec `)).toBe(true);
    // The token must only appear in the env assignment, never in codex's argv.
    expect(cmd.split("s3cr3t-token")).toHaveLength(2);
    // MCP alone must not switch hooks on.
    expect(cmd).not.toContain("hooks=");
  });

  it("launches plain, without MCP, when the Codex probe fails (older Codex)", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const manager = new SessionManager(
      { workspaceRoot: tmpRoot, claudeArgs: [], codexPath: "/bin/echo" },
      null,
      async () => null,
    );
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
      withHooks: true,
      withMcp: true,
      mcpPort: 4242,
      mcpToken: "s3cr3t-token",
    });

    expect(command[2]!).toBe(`exec ${shellQuote("/bin/echo")}`);
  });

  it("leaves Tempest hooks out when codexArgs defines its own hooks", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const manager = new SessionManager(
      {
        workspaceRoot: tmpRoot,
        claudeArgs: [],
        codexPath: "/bin/echo",
        codexArgs: ["-c", "hooks.Stop=[]"],
      },
      null,
      async () => ({ k: "sha256:1" }),
    );
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
      withHooks: true,
    });

    expect(command[2]!).not.toContain("tempest-hook.ts");
    expect(command[2]!).toContain(shellQuote("hooks.Stop=[]"));
  });

  it("skips MCP injection when the port or token is missing", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const manager = new SessionManager(
      { workspaceRoot: tmpRoot, claudeArgs: [], codexPath: "/bin/echo" },
      null,
      async () => null,
    );
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
      withMcp: true,
    });

    expect(command[2]!).toBe(`exec ${shellQuote("/bin/echo")}`);
  });

  it("injects configured Codex env vars from the keychain before exec", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      codexPath: "/bin/echo",
      codexEnvVarNames: ["OPENAI_API_KEY", "MISSING_VAR"],
    };

    const fakeKeychain = {
      setSecret: async () => {},
      deleteSecret: async () => {},
      getSecret: async (name: string) => {
        if (name === "OPENAI_API_KEY") return "sk-test";
        return null;
      },
    };

    const manager = new SessionManager(config, fakeKeychain);
    const { command } = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
    });

    const cmd = command[2]!;
    expect(cmd).toContain(`OPENAI_API_KEY=${shellQuote("sk-test")}`);
    expect(cmd).not.toContain("MISSING_VAR=");
    expect(cmd.indexOf("OPENAI_API_KEY=")).toBeLessThan(cmd.indexOf("exec "));
  });
});

describe("SessionManager batch commands", () => {
  it("builds Claude non-interactive command with prompt after configured args", async () => {
    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: ["--model", "sonnet"],
      claudePath: "/bin/echo",
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildClaudeBatchCommand({
      workspacePath: tmpRoot,
      prompt: "Summarize O'Brien's changes",
    });

    const cmd = command[2]!;
    expect(cmd).toContain(`exec ${shellQuote("/bin/echo")}`);
    expect(cmd).toContain(shellQuote("-p"));
    expect(cmd.indexOf(shellQuote("--model"))).toBeLessThan(cmd.indexOf(shellQuote("Summarize O'Brien's changes")));
    expect(cmd).toContain(shellQuote("Summarize O'Brien's changes"));
  });

  it("builds Pi non-interactive command with extension, env vars, args, and prompt", async () => {
    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      piPath: "/bin/echo",
      piArgs: ["--model", "test"],
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildPiBatchCommand({
      workspacePath: tmpRoot,
      prompt: "Run checks",
    });

    const cmd = command[2]!;
    expect(cmd).toContain(shellQuote("-e"));
    expect(cmd).toContain(shellQuote(HookSettingsBuilder.piExtensionPath));
    expect(cmd).toContain(shellQuote("-p"));
    expect(cmd.indexOf(shellQuote("--model"))).toBeLessThan(cmd.indexOf(shellQuote("Run checks")));
  });

  it("builds Codex exec command with configured args before prompt", async () => {
    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      codexPath: "/bin/echo",
      codexArgs: ["--model", "gpt-5"],
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildCodexBatchCommand({
      workspacePath: tmpRoot,
      prompt: "Inspect scheduled run",
    });

    const cmd = command[2]!;
    expect(cmd).toContain(shellQuote("exec"));
    expect(cmd.indexOf(shellQuote("--model"))).toBeLessThan(cmd.indexOf(shellQuote("Inspect scheduled run")));
    expect(cmd).toContain(shellQuote("Inspect scheduled run"));
  });
});

describe("SessionManager.buildClaudeCommand", () => {
  it("shell-quotes Claude binary path and args", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const config: AppConfig = {
      workspaceRoot: tmpRoot,
      claudeArgs: ["--flag", "value with spaces", "--name=O'Brien"],
      claudePath: "/bin/echo",
    };

    const manager = new SessionManager(config);
    const { command } = await manager.buildClaudeCommand({
      workspacePath: tmpRoot,
      resume: false,
      withHooks: false,
      planMode: true,
    });

    expect(command[0]).toBe("/bin/zsh");
    expect(command[1]).toBe("-lic");

    const cmd = command[2]!;
    expect(cmd).toContain(`exec ${shellQuote("/bin/echo")}`);
    expect(cmd).toContain(shellQuote("--permission-mode"));
    expect(cmd).toContain(shellQuote("plan"));
    expect(cmd).toContain(shellQuote("--flag"));
    expect(cmd).toContain(shellQuote("value with spaces"));
    expect(cmd).toContain(shellQuote("--name=O'Brien"));
  });

  it("does not throw when ~/.claude/projects is missing during resume checks", async () => {
    mkdirSync(tmpRoot, { recursive: true });

    const isolatedHome = join(tmpRoot, "home-no-projects");
    mkdirSync(isolatedHome, { recursive: true });

    const previousHome = process.env.HOME;
    process.env.HOME = isolatedHome;

    try {
      const config: AppConfig = {
        workspaceRoot: tmpRoot,
        claudeArgs: [],
        claudePath: "/bin/echo",
      };

      const manager = new SessionManager(config);
      const { command } = await manager.buildClaudeCommand({
        workspacePath: tmpRoot,
        resume: true,
        sessionId: "missing-session",
        withHooks: false,
      });

      expect(command[2]!).not.toContain("--resume");
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });
});

describe("SessionManager.buildAntigravityCommand", () => {
  // Resolved so neither path has a symlinked spelling (/tmp → /private/tmp).
  const agyRoot = join(realpathSync("/tmp"), `tempest-agy-session-test-${process.pid}-${Date.now()}`);
  const workspacePath = join(agyRoot, "ws");
  const injectionRoot = join(agyRoot, "zz-inject");
  const knownId = "11111111-1111-4111-8111-111111111111";
  const workspaceKey = createHash("sha256").update(workspacePath).digest("hex").slice(0, 16);
  const injectionDir = join(injectionRoot, "tempest-agy", workspaceKey);

  afterAll(() => {
    rmSync(agyRoot, { recursive: true, force: true });
  });

  function manager(config: Partial<AppConfig> = {}, opts: { injectionRoot?: string; keychain?: any } = {}) {
    return new SessionManager(
      { workspaceRoot: agyRoot, claudeArgs: [], antigravityPath: "/bin/echo", ...config },
      opts.keychain ?? null,
      undefined,
      {
        injectionRoot: opts.injectionRoot ?? injectionRoot,
        conversationExists: async (id) => id === knownId,
      },
    );
  }

  it("launches plain agy with user args last", async () => {
    const { command } = await manager({ antigravityArgs: ["--model", "flash", "--name=O'Brien"] })
      .buildAntigravityCommand({ workspacePath });
    expect(command.slice(0, 2)).toEqual(["/bin/zsh", "-lic"]);
    const cmd = command[2]!;
    expect(cmd).toContain(`exec ${shellQuote("/bin/echo")}`);
    expect(cmd).toContain(shellQuote("--name=O'Brien"));
    expect(cmd).not.toContain(shellQuote("--add-dir"));
    expect(cmd).not.toContain(shellQuote("--conversation"));
    expect(cmd).not.toContain(shellQuote("--continue"));
  });

  it("resumes a known conversation by id and starts fresh for an unknown one", async () => {
    const known = (await manager().buildAntigravityCommand({ workspacePath, sessionId: knownId })).command[2]!;
    expect(known).toContain(`${shellQuote("--conversation")} ${shellQuote(knownId)}`);

    const unknown = (
      await manager().buildAntigravityCommand({
        workspacePath,
        sessionId: "22222222-2222-4222-8222-222222222222",
      })
    ).command[2]!;
    expect(unknown).not.toContain(shellQuote("--conversation"));
  });

  it("continues the latest conversation for --continue tabs", async () => {
    const cmd = (await manager().buildAntigravityCommand({ workspacePath, resume: true })).command[2]!;
    expect(cmd).toContain(shellQuote("--continue"));
  });

  it("adds a Tempest-owned --add-dir holding hooks and the MCP server", async () => {
    const cmd = (
      await manager({ antigravityArgs: ["--model", "flash"] }).buildAntigravityCommand({
        workspacePath,
        withHooks: true,
        withMcp: true,
        mcpPort: 4567,
        mcpToken: "s3cr3t-token",
      })
    ).command[2]!;
    expect(cmd).toContain(`${shellQuote("--add-dir")} ${shellQuote(injectionDir)}`);
    expect(cmd.indexOf(shellQuote("--add-dir"))).toBeLessThan(cmd.indexOf(shellQuote("--model")));
    // The token lives in the private config file, never in argv.
    expect(cmd).not.toContain("s3cr3t-token");

    const hooks = JSON.parse(readFileSync(join(injectionDir, ".agents", "hooks.json"), "utf8"));
    expect(hooks.tempest.Stop[0].command).toContain(
      `stop ${shellQuote(HookSettingsBuilder.socketPath)} antigravity`,
    );
    const mcp = JSON.parse(readFileSync(join(injectionDir, ".agents", "mcp_config.json"), "utf8"));
    expect(mcp.mcpServers["tempest"].url).toBe(`http://127.0.0.1:4567/mcp/${workspaceKey}`);
    expect(mcp.mcpServers["tempest"].headers.Authorization).toBe("Bearer s3cr3t-token");
  });

  it("launches without hooks when the hook directory would become agy's working directory", async () => {
    const cmd = (
      await manager({}, { injectionRoot: join(agyRoot, "aa-inject") }).buildAntigravityCommand({
        workspacePath,
        withHooks: true,
      })
    ).command[2]!;
    expect(cmd).not.toContain(shellQuote("--add-dir"));
  });

  it("injects configured env vars from the keychain before exec", async () => {
    const keychain = {
      setSecret: async () => {},
      deleteSecret: async () => {},
      getSecret: async (name: string) => (name === "GEMINI_API_KEY" ? "g-test" : null),
    };
    const cmd = (
      await manager({ antigravityEnvVarNames: ["GEMINI_API_KEY", "MISSING"] }, { keychain })
        .buildAntigravityCommand({ workspacePath })
    ).command[2]!;
    expect(cmd).toContain(`GEMINI_API_KEY=${shellQuote("g-test")}`);
    expect(cmd).not.toContain("MISSING=");
    expect(cmd.indexOf("GEMINI_API_KEY=")).toBeLessThan(cmd.indexOf("exec "));
  });

  it("builds a print-mode batch command with args before the prompt", async () => {
    const cmd = (
      await manager({ antigravityArgs: ["--model", "flash"] }).buildAntigravityBatchCommand({
        workspacePath,
        prompt: "Inspect scheduled run",
      })
    ).command[2]!;
    expect(cmd).toContain(shellQuote("-p"));
    expect(cmd.indexOf(shellQuote("--model"))).toBeLessThan(cmd.indexOf(shellQuote("Inspect scheduled run")));
  });

  it("appends interactive --model, --effort, and --prompt-interactive after user args", async () => {
    const res = await manager({ antigravityArgs: ["--model", "default-m"] }).buildAntigravityCommand({
      workspacePath,
      withHooks: true,
      model: "pro",
      effort: "high",
      prompt: "Review this change",
    });
    const cmd = res.command[2]!;
    expect(res.hooksActive).toBe(true);
    expect(cmd).toContain(shellQuote("--model"));
    expect(cmd).toContain(shellQuote("pro"));
    expect(cmd).toContain(shellQuote("--effort"));
    expect(cmd).toContain(shellQuote("high"));
    expect(cmd).toContain(shellQuote("--prompt-interactive"));
    expect(cmd).toContain(shellQuote("Review this change"));
    expect(cmd.indexOf(shellQuote("default-m"))).toBeLessThan(cmd.indexOf(shellQuote("pro")));
  });
});

describe("SessionManager interactive prompt, model, and effort flags", () => {
  it("passes --model, --effort, and -- <prompt> to Claude after claudeArgs", async () => {
    mkdirSync(tmpRoot, { recursive: true });
    const manager = new SessionManager({
      workspaceRoot: tmpRoot,
      claudePath: "/bin/echo",
      claudeArgs: ["--dangerously-skip-permissions"],
    });
    const res = await manager.buildClaudeCommand({
      workspacePath: tmpRoot,
      resume: false,
      withHooks: false,
      planMode: true,
      model: "opus",
      effort: "max",
      prompt: "--not-a-flag review",
    });
    const cmd = res.command[2]!;
    expect(cmd).toContain(shellQuote("--permission-mode"));
    expect(cmd).toContain(shellQuote("plan"));
    expect(cmd).toContain(shellQuote("--model"));
    expect(cmd).toContain(shellQuote("opus"));
    expect(cmd).toContain(shellQuote("--effort"));
    expect(cmd).toContain(shellQuote("max"));
    expect(cmd).toContain(`${shellQuote("--")} ${shellQuote("--not-a-flag review")}`);
  });

  it("passes --model, -c model_reasoning_effort, and -- <prompt> to Codex and reports hooksActive", async () => {
    mkdirSync(tmpRoot, { recursive: true });
    const manager = new SessionManager(
      {
        workspaceRoot: tmpRoot,
        claudeArgs: [],
        codexPath: "/bin/echo",
        codexArgs: [],
      },
      null,
      async () => null,
    );
    const res = await manager.buildCodexCommand({
      workspacePath: tmpRoot,
      withHooks: true,
      model: "gpt-5",
      effort: "high",
      prompt: "Audit security",
    });
    const cmd = res.command[2]!;
    expect(res.hooksActive).toBe(false);
    expect(res.hooksDisabledReason).toBeTruthy();
    expect(cmd).toContain(shellQuote("--model"));
    expect(cmd).toContain(shellQuote("gpt-5"));
    expect(cmd).toContain(shellQuote('model_reasoning_effort="high"'));
    expect(cmd).toContain(`${shellQuote("--")} ${shellQuote("Audit security")}`);
  });

  it("passes --model, --thinking, and -- <prompt> to Pi", async () => {
    mkdirSync(tmpRoot, { recursive: true });
    const manager = new SessionManager({
      workspaceRoot: tmpRoot,
      claudeArgs: [],
      piPath: "/bin/echo",
      piArgs: [],
    });
    const res = await manager.buildPiCommand({
      workspacePath: tmpRoot,
      model: "anthropic/claude-sonnet",
      effort: "medium",
      prompt: "Explain module",
    });
    const cmd = res.command[2]!;
    expect(cmd).toContain(shellQuote("--model"));
    expect(cmd).toContain(shellQuote("anthropic/claude-sonnet"));
    expect(cmd).toContain(shellQuote("--thinking"));
    expect(cmd).toContain(shellQuote("medium"));
    expect(cmd).toContain(`${shellQuote("--")} ${shellQuote("Explain module")}`);
  });
});
