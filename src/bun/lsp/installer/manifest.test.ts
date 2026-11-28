import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManifestStore } from "./manifest";

const tmpRoot = mkdtempSync(join(tmpdir(), "tempest-manifest-test-"));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("ManifestStore", () => {
  it("returns an empty manifest when the file is missing or corrupt", async () => {
    const path = join(tmpRoot, "corrupt", "manifest.json");
    expect(await new ManifestStore(path).read()).toEqual({ version: 1, servers: {} });

    const store = new ManifestStore(join(tmpRoot, "corrupt.json"));
    writeFileSync(join(tmpRoot, "corrupt.json"), "{ not json");
    expect(await store.read()).toEqual({ version: 1, servers: {} });
  });

  it("keeps every entry when separate stores write the same file concurrently", async () => {
    // Mirrors production: the npm, github-release, and toolchain
    // installers each own a ManifestStore over one manifest.json.
    const path = join(tmpRoot, "concurrent", "manifest.json");
    const stores = [new ManifestStore(path), new ManifestStore(path), new ManifestStore(path)];

    const names = Array.from({ length: 30 }, (_, i) => `server-${i}`);
    await Promise.all(
      names.map((name, i) => stores[i % stores.length]!.setServer(name, `1.0.${i}`)),
    );

    const { servers } = await new ManifestStore(path).read();
    expect(Object.keys(servers).sort()).toEqual([...names].sort());
    expect(servers["server-7"]).toBe("1.0.7");
  });
});
