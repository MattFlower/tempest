import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubReleaseInstaller } from "./github-release-installer";
import { ManifestStore } from "./manifest";
import type { ServerRecipe } from "../recipes";

const tmpRoot = mkdtempSync(join(tmpdir(), "tempest-gh-installer-test-"));
const realFetch = globalThis.fetch;

function recipe(tag: string): ServerRecipe {
  return {
    name: "fake-ls",
    languageIds: ["fake"],
    installer: {
      kind: "github",
      repo: "example/fake-ls",
      tag,
      asset: { "darwin-arm64": "fake-ls-macos", "darwin-x64": "fake-ls-macos" },
      extract: "none",
      binary: "fake-ls",
    },
    args: [],
  };
}

function stubFetch(impl: (url: string) => Response | Promise<Response>): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    return impl(url);
  }) as unknown as typeof fetch;
  return urls;
}

// The installer only supports macOS (detectPlatform throws elsewhere).
describe.skipIf(process.platform !== "darwin")("GithubReleaseInstaller", () => {
  let installDir: string;
  let manifest: ManifestStore;
  let installer: GithubReleaseInstaller;
  let binaryPath: string;

  beforeEach(() => {
    installDir = mkdtempSync(join(tmpRoot, "lsp-"));
    manifest = new ManifestStore(join(installDir, "manifest.json"));
    installer = new GithubReleaseInstaller({ installDir, manifest });
    binaryPath = join(installDir, "bin", "fake-ls", "fake-ls");
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  async function installV1(): Promise<void> {
    stubFetch(() => new Response("v1 binary"));
    await installer.resolve(recipe("v1"));
  }

  it("installs a fresh server and records it in the manifest", async () => {
    const urls = stubFetch(() => new Response("v1 binary"));

    const result = await installer.resolve(recipe("v1"));

    expect(result.binaryPath).toBe(binaryPath);
    expect(readFileSync(binaryPath, "utf8")).toBe("v1 binary");
    expect(urls).toEqual(["https://github.com/example/fake-ls/releases/download/v1/fake-ls-macos"]);
    expect((await manifest.read()).servers["fake-ls"]).toBe("v1");
    expect(readdirSync(join(installDir, "bin"))).toEqual(["fake-ls"]);
  });

  it("replaces the old version's files on a successful upgrade", async () => {
    await installV1();
    writeFileSync(join(installDir, "bin", "fake-ls", "leftover-from-v1"), "x");
    stubFetch(() => new Response("v2 binary"));

    await installer.resolve(recipe("v2"));

    expect(readFileSync(binaryPath, "utf8")).toBe("v2 binary");
    expect(existsSync(join(installDir, "bin", "fake-ls", "leftover-from-v1"))).toBe(false);
    expect((await manifest.read()).servers["fake-ls"]).toBe("v2");
    expect(readdirSync(join(installDir, "bin"))).toEqual(["fake-ls"]);
  });

  it("keeps and uses the installed version when an upgrade download fails", async () => {
    await installV1();
    stubFetch(() => new Response("nope", { status: 503 }));
    const progress: string[] = [];

    const result = await installer.resolve(recipe("v2"), (line) => progress.push(line));

    expect(result.binaryPath).toBe(binaryPath);
    expect(readFileSync(binaryPath, "utf8")).toBe("v1 binary");
    // Manifest still says v1, so the next resolve retries the upgrade.
    expect((await manifest.read()).servers["fake-ls"]).toBe("v1");
    expect(progress.at(-1)).toContain("using installed v1");
    expect(readdirSync(join(installDir, "bin"))).toEqual(["fake-ls"]);

    stubFetch(() => new Response("v2 binary"));
    await installer.resolve(recipe("v2"));
    expect(readFileSync(binaryPath, "utf8")).toBe("v2 binary");
    expect((await manifest.read()).servers["fake-ls"]).toBe("v2");
  });

  it("keeps the installed version when the network is unreachable", async () => {
    await installV1();
    stubFetch(() => {
      throw new Error("getaddrinfo ENOTFOUND github.com");
    });

    const result = await installer.resolve(recipe("v2"));

    expect(result.binaryPath).toBe(binaryPath);
    expect(readFileSync(binaryPath, "utf8")).toBe("v1 binary");
  });

  it("throws on a failed fresh install and leaves nothing behind", async () => {
    stubFetch(() => new Response("nope", { status: 404 }));

    await expect(installer.resolve(recipe("v1"))).rejects.toThrow("HTTP 404");

    expect((await manifest.read()).servers["fake-ls"]).toBeUndefined();
    mkdirSync(join(installDir, "bin"), { recursive: true });
    expect(readdirSync(join(installDir, "bin"))).toEqual([]);
  });

  it("throws when the old binary lives at a different path than the new recipe's", async () => {
    // clangd-style: the binary path embeds the version, so there is no
    // old binary at the new path to fall back to.
    await installV1();
    stubFetch(() => new Response("nope", { status: 503 }));
    const moved = recipe("v2");
    if (moved.installer.kind === "github") moved.installer.binary = "fake-ls_v2/fake-ls";

    await expect(installer.resolve(moved)).rejects.toThrow("HTTP 503");

    // …but the v1 install is still intact on disk.
    expect(readFileSync(binaryPath, "utf8")).toBe("v1 binary");
  });
});
