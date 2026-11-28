import { realpathSync } from "node:fs";

const realpathCache = new Map<string, string>();

function cachedRealpath(path: string): string {
  let real = realpathCache.get(path);
  if (real === undefined) {
    try {
      real = realpathSync(path);
    } catch {
      real = path;
    }
    realpathCache.set(path, real);
  }
  return real;
}

/**
 * Map the cwd a hook reported onto the workspace path Tempest knows.
 * Activity is keyed on the exact workspace path string, but Codex reports a
 * symlink-resolved cwd, so a workspace reached through a symlink would
 * otherwise never match.
 */
export function workspacePathForHookCwd(cwd: string, workspacePaths: readonly string[]): string {
  if (workspacePaths.includes(cwd)) return cwd;
  return workspacePaths.find((path) => cachedRealpath(path) === cwd) ?? cwd;
}
