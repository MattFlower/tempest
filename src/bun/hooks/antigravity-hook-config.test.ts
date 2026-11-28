import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  ANTIGRAVITY_HOOK_EVENTS,
  antigravityInjectionDir,
  buildAntigravityHooksJson,
  buildAntigravityMcpConfigJson,
  injectionSortsAfterWorkspace,
  writeAntigravityInjection,
} from "./antigravity-hook-config";

const tmpRoot = join(realpathSync("/tmp"), `tempest-agy-hook-test-${process.pid}-${Date.now()}`);

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("buildAntigravityHooksJson", () => {
  const hooks = JSON.parse(buildAntigravityHooksJson("bun /app/tempest-hook.ts", "'/tmp/t.sock'"));

  it("defines one flat handler list per agy event under a single named hook", () => {
    expect(Object.keys(hooks)).toEqual(["tempest"]);
    expect(Object.keys(hooks.tempest).sort()).toEqual(
      ANTIGRAVITY_HOOK_EVENTS.map(([event]) => event).sort(),
    );
    for (const [agyEvent, eventType] of ANTIGRAVITY_HOOK_EVENTS) {
      const [handler] = hooks.tempest[agyEvent];
      expect(handler.type).toBe("command");
      expect(handler.timeout).toBeGreaterThan(0);
      // exec keeps the hook a direct child of agy so its ppid maps to the tab.
      expect(handler.command).toBe(`exec bun /app/tempest-hook.ts ${eventType} '/tmp/t.sock' antigravity`);
    }
  });

  it("never registers PreToolUse, whose handlers must return a permission decision", () => {
    expect(hooks.tempest.PreToolUse).toBeUndefined();
  });
});

describe("buildAntigravityMcpConfigJson", () => {
  it("points at the workspace's MCP endpoint with the bearer token", () => {
    const config = JSON.parse(buildAntigravityMcpConfigJson(4321, "tok", "abc/def"));
    expect(config.mcpServers["tempest-webpage"]).toEqual({
      url: "http://127.0.0.1:4321/mcp/abc%2Fdef",
      headers: { Authorization: "Bearer tok" },
    });
  });
});

describe("injectionSortsAfterWorkspace", () => {
  it("accepts the default temp-dir location for a typical home workspace", () => {
    expect(injectionSortsAfterWorkspace(antigravityInjectionDir("k"), "/Users/me/code/app")).toBe(true);
  });

  it("rejects a directory that sorts before the workspace", () => {
    expect(injectionSortsAfterWorkspace("/Users/me/.config/tempest-agy/k", "/Users/me/code/app")).toBe(false);
  });

  it("checks symlink-resolved spellings too", () => {
    const real = join(tmpRoot, "a-real");
    const link = join(tmpRoot, "z-link");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    // "m-inject" sorts after the link's resolved path but before the link itself.
    expect(injectionSortsAfterWorkspace(join(tmpRoot, "m-inject"), link)).toBe(false);
    expect(injectionSortsAfterWorkspace(join(tmpRoot, "zz-inject"), link)).toBe(true);
  });
});

describe("writeAntigravityInjection", () => {
  it("writes private hooks and MCP files, and empties ones not requested", async () => {
    const dir = join(tmpRoot, "inject");
    await writeAntigravityInjection({ injectionDir: dir, hooksJson: '{"x":1}', mcpConfigJson: '{"y":2}' });
    const agents = join(dir, ".agents");
    expect(readFileSync(join(agents, "hooks.json"), "utf8")).toBe('{"x":1}');
    expect(readFileSync(join(agents, "mcp_config.json"), "utf8")).toBe('{"y":2}');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(agents, "mcp_config.json")).mode & 0o777).toBe(0o600);

    await writeAntigravityInjection({ injectionDir: dir, hooksJson: '{"x":1}' });
    expect(JSON.parse(readFileSync(join(agents, "mcp_config.json"), "utf8"))).toEqual({ mcpServers: {} });
  });
});
