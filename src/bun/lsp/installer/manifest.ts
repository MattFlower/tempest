// ============================================================
// Tempest-written manifest of installed LSP servers.
//
// Lives at ~/.config/tempest/lsp/manifest.json. Records which recipe is
// installed at which version, separately from `package.json` (which
// `bun install` controls) — so we can detect "version pin in source has
// moved past what's on disk" without scanning node_modules.
//
// Format is intentionally minimal: a version field for forward compat,
// and a flat `servers` map keyed by recipe.name. If the file is missing
// or unparseable we treat it as "nothing installed" — the next install
// rewrites it.
// ============================================================

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LSP_INSTALL_DIR } from "../../config/paths";
import { join } from "node:path";

export interface Manifest {
  version: 1;
  /** recipe.name → installed version string. */
  servers: Record<string, string>;
}

const MANIFEST_PATH = join(LSP_INSTALL_DIR, "manifest.json");

/**
 * Tail of the per-file write lock, keyed by manifest path. Module-level
 * (not per-instance) on purpose: the npm, github-release, and toolchain
 * installers each hold their own ManifestStore but all write the same
 * manifest.json, so the read-modify-write in `setServer` has to be
 * serialized across instances or two installs finishing together lose
 * one of the entries.
 */
const writeTails = new Map<string, Promise<void>>();

function emptyManifest(): Manifest {
  return { version: 1, servers: {} };
}

export class ManifestStore {
  /** `path` is overridable for tests; production code uses the default. */
  constructor(private readonly path: string = MANIFEST_PATH) {}

  async read(): Promise<Manifest> {
    const file = Bun.file(this.path);
    if (!(await file.exists())) return emptyManifest();
    try {
      const data = (await file.json()) as unknown;
      if (
        data
        && typeof data === "object"
        && (data as { version?: unknown }).version === 1
        && (data as { servers?: unknown }).servers
        && typeof (data as { servers: unknown }).servers === "object"
      ) {
        // Filter to string values only — anything else is corruption.
        const raw = (data as { servers: Record<string, unknown> }).servers;
        const servers: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") servers[k] = v;
        }
        return { version: 1, servers };
      }
    } catch {
      // fall through
    }
    return emptyManifest();
  }

  async write(manifest: Manifest): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true });
    await Bun.write(this.path, JSON.stringify(manifest, null, 2));
  }

  /**
   * Read, set one entry, write — serialized against every other
   * `setServer` on the same file (see `writeTails`). A failed write
   * rejects for its own caller but doesn't poison later ones.
   */
  setServer(name: string, version: string): Promise<void> {
    const prev = writeTails.get(this.path) ?? Promise.resolve();
    const next = prev.then(async () => {
      const m = await this.read();
      m.servers[name] = version;
      await this.write(m);
    });
    writeTails.set(
      this.path,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }
}
