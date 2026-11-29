import { describe, expect, it } from "bun:test";
import {
  buildCodexHooksToml,
  buildCodexMcpServerToml,
  codexArgsOverrideHooks,
  CODEX_HOOK_EVENTS,
  parseHooksListTrust,
} from "./codex-hook-config";

const HOOK = "bun /app/tempest-hook.ts";
const SOCK = "'/tmp/tempest-501.sock'";

function parse(value: string): any {
  return (Bun.TOML.parse(`v = ${value}`) as any).v;
}

describe("buildCodexHooksToml", () => {
  it("emits valid inline TOML with one command hook per Codex event", () => {
    const hooks = parse(buildCodexHooksToml(HOOK, SOCK));

    expect(Object.keys(hooks).sort()).toEqual(CODEX_HOOK_EVENTS.map(([e]) => e).sort());
    expect(hooks.UserPromptSubmit).toEqual([
      {
        hooks: [
          { type: "command", command: `${HOOK} user_prompt ${SOCK}`, timeout: 10 },
        ],
      },
    ]);
    expect(hooks.PermissionRequest[0].hooks[0].command).toBe(
      `${HOOK} permission_request ${SOCK}`,
    );
    expect(hooks.PostToolUse[0].hooks[0].command).toBe(`${HOOK} post_tool_use ${SOCK}`);
  });

  it("limits SessionStart to startup and resume so compaction is not reported as idle", () => {
    const hooks = parse(buildCodexHooksToml(HOOK, SOCK));
    expect(hooks.SessionStart[0].matcher).toBe("^(startup|resume)$");
    expect(hooks.Stop[0].matcher).toBeUndefined();
  });

  it("reports PreModelRequest so a denied approval still clears NeedsInput", () => {
    const hooks = parse(buildCodexHooksToml(HOOK, SOCK));
    expect(hooks.PreModelRequest[0].hooks[0].command).toBe(`${HOOK} model_request ${SOCK}`);
  });

  it("reports Interrupt as stop and keeps short-lived events under Codex's 3s clamp", () => {
    const hooks = parse(buildCodexHooksToml(HOOK, SOCK));
    expect(hooks.Interrupt[0].hooks[0].command).toBe(`${HOOK} stop ${SOCK}`);
    expect(hooks.Interrupt[0].hooks[0].timeout).toBe(3);
    expect(hooks.SessionEnd[0].hooks[0].timeout).toBe(3);
  });

  it("escapes quotes and backslashes in the hook command", () => {
    const hooks = parse(buildCodexHooksToml(`bun '/a "b"\\c/hook.ts'`, SOCK));
    expect(hooks.Stop[0].hooks[0].command).toBe(`bun '/a "b"\\c/hook.ts' stop ${SOCK}`);
  });

  it("includes trusted hashes under state when trust is supplied", () => {
    const key = "/<session-flags>/config.toml:stop:0:0";
    const hooks = parse(buildCodexHooksToml(HOOK, SOCK, { [key]: "sha256:abc" }));
    expect(hooks.state).toEqual({ [key]: { trusted_hash: "sha256:abc" } });
  });

  it("omits state when no trust is supplied", () => {
    expect(parse(buildCodexHooksToml(HOOK, SOCK)).state).toBeUndefined();
    expect(parse(buildCodexHooksToml(HOOK, SOCK, {})).state).toBeUndefined();
  });
});

describe("codexArgsOverrideHooks", () => {
  it("detects user hook overrides in every -c spelling", () => {
    expect(codexArgsOverrideHooks(["-c", "hooks.Stop=[]"])).toBe(true);
    expect(codexArgsOverrideHooks(["--config", "hooks={}"])).toBe(true);
    expect(codexArgsOverrideHooks(["--config=hooks.state={}"])).toBe(true);
  });

  it("ignores other overrides and bare flags", () => {
    expect(codexArgsOverrideHooks([])).toBe(false);
    expect(codexArgsOverrideHooks(["-c", "model=\"o3\"", "--search"])).toBe(false);
    expect(codexArgsOverrideHooks(["-c", "features.hooks=true"])).toBe(false);
    expect(codexArgsOverrideHooks(["hooks=x"])).toBe(false);
  });
});

describe("buildCodexMcpServerToml", () => {
  it("points at the per-workspace MCP URL and reads the token from the environment", () => {
    const toml = buildCodexMcpServerToml(4242, "abc123");
    expect(parse(toml)).toEqual({
      url: "http://127.0.0.1:4242/mcp/abc123",
      bearer_token_env_var: "TEMPEST_MCP_TOKEN",
      tool_timeout_sec: 360,
    });
  });
});

describe("parseHooksListTrust", () => {
  const sessionHooks = CODEX_HOOK_EVENTS.map(([event], i) => ({
    key: `/<session-flags>/config.toml:${event}:0:0`,
    source: "sessionFlags",
    currentHash: `sha256:${i}`,
    trustStatus: "untrusted",
  }));

  it("collects key → hash for session-flag hooks only", () => {
    const trust = parseHooksListTrust({
      result: {
        data: [
          {
            cwd: "/w",
            hooks: [
              { key: "/home/.codex/hooks.json:stop:0:0", source: "user", currentHash: "sha256:x" },
              ...sessionHooks,
            ],
          },
        ],
      },
    });

    expect(Object.keys(trust!)).toHaveLength(CODEX_HOOK_EVENTS.length);
    expect(trust!["/<session-flags>/config.toml:Stop:0:0"]).toBe(
      `sha256:${CODEX_HOOK_EVENTS.findIndex(([e]) => e === "Stop")}`,
    );
    expect(trust!["/home/.codex/hooks.json:stop:0:0"]).toBeUndefined();
  });

  it("returns null when Codex did not report every Tempest hook", () => {
    expect(
      parseHooksListTrust({ result: { data: [{ hooks: sessionHooks.slice(1) }] } }),
    ).toBeNull();
  });

  it("returns null for error or malformed responses", () => {
    expect(parseHooksListTrust({ error: { code: -32601, message: "Method not found" } })).toBeNull();
    expect(parseHooksListTrust(undefined)).toBeNull();
    expect(parseHooksListTrust({ result: {} })).toBeNull();
  });
});
