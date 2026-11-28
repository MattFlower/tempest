import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { workspacePathForHookCwd } from "./hook-cwd";

const root = join("/tmp", `tempest-hook-cwd-test-${Date.now()}`);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("workspacePathForHookCwd", () => {
  it("maps a symlink-resolved cwd back to the workspace path Tempest knows", () => {
    const real = join(root, "real");
    const link = join(root, "link");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);

    expect(workspacePathForHookCwd(realpathSync(real), ["/other", link])).toBe(link);
  });

  it("returns exact matches and unknown paths unchanged", () => {
    expect(workspacePathForHookCwd("/a/b", ["/a/b", "/c"])).toBe("/a/b");
    expect(workspacePathForHookCwd("/nowhere", ["/a/b"])).toBe("/nowhere");
  });
});
