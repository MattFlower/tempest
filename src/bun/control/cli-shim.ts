import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TEMPEST_DIR } from "../config/paths";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface InstallCliShimOptions {
  binDir?: string;
  bunPath?: string;
  cliScriptPath?: string;
}

export interface InstalledCliShim {
  binDir: string;
  shimPath: string;
  bunPath: string;
  cliScriptPath: string;
}

/**
 * Locate the bundled `tempest-cli.js` (packaged build) or fall back to the
 * built dist artifact / TypeScript source when running in dev or tests.
 */
export function resolveCliScriptPath(baseDir: string = import.meta.dir): string {
  const candidates = [
    // Packaged Electrobun build: index.js and copied tempest-cli.js both live in Resources/app/bun/
    join(baseDir, "tempest-cli.js"),
    // Running from src/bun/control/ after `bun run build:cli`
    resolve(baseDir, "../../cli/dist/tempest-cli.js"),
    // Running from src/bun/control/ directly in tests without pre-building dist
    resolve(baseDir, "../../cli/index.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  console.warn(
    `[control] tempest CLI script not found in any expected location (checked: ${candidates.join(", ")})`,
  );
  return candidates[0]!;
}

/**
 * Write an executable POSIX shim at `$TEMPEST_DIR/bin/tempest` that invokes
 * Tempest's bundled Bun (`process.execPath`) on the bundled CLI script.
 * Safe in signed macOS `.app` bundles because it never modifies the bundle.
 */
export function installCliShim(options: InstallCliShimOptions = {}): InstalledCliShim {
  const binDir = options.binDir ?? join(TEMPEST_DIR, "bin");
  const bunPath = options.bunPath ?? process.execPath;
  const cliScriptPath = options.cliScriptPath ?? resolveCliScriptPath();

  mkdirSync(binDir, { recursive: true, mode: 0o755 });

  const shimPath = join(binDir, "tempest");
  const contents = [
    "#!/bin/sh",
    "# Managed by Tempest — rewritten on launch to point at the active app bundle.",
    `exec ${shellQuote(bunPath)} ${shellQuote(cliScriptPath)} "$@"`,
    "",
  ].join("\n");

  const tmpPath = join(
    dirname(shimPath),
    `.tempest.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  writeFileSync(tmpPath, contents, { mode: 0o755 });
  chmodSync(tmpPath, 0o755);
  renameSync(tmpPath, shimPath);

  return { binDir, shimPath, bunPath, cliScriptPath };
}
