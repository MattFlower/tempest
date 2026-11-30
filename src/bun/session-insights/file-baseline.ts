// ============================================================
// File baselines — the version of a file before a session changed it,
// so the editor can mark which lines the session touched.
//
// Sources, best first:
//   1. Claude Code's file-history backup at version 1 (exact).
//   2. Undoing the session's recorded edits against the current text.
//   3. The last committed version (jj `@-` / git `HEAD`).
// ============================================================

import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { FileEditOp } from "./insights-accumulator";

/**
 * Undo `ops` (oldest first) against `current`, newest first. Returns null
 * when an edit can't be located unambiguously — e.g. the file was changed
 * again after the session, or a whole-file write overwrote unknown text.
 */
export function undoEdits(current: string, ops: FileEditOp[]): string | null {
  let text = current;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!;
    switch (op.kind) {
      case "create":
        return "";
      case "write":
        // Nothing before a created file; an overwrite leaves no trace of the old text.
        return op.created === true ? "" : null;
      case "opaque":
        return null;
      case "replace": {
        for (let j = op.edits.length - 1; j >= 0; j--) {
          const edit = op.edits[j]!;
          const undone = undoReplace(text, edit.oldText, edit.newText, edit.all);
          if (undone === null) return null;
          text = undone;
        }
        break;
      }
    }
  }
  return text;
}

function undoReplace(text: string, oldText: string, newText: string, all: boolean): string | null {
  if (oldText === newText) return text;
  if (newText === "") return null; // a pure deletion leaves nothing to find
  const first = text.indexOf(newText);
  if (first < 0) return null;
  if (all) return text.split(newText).join(oldText);
  if (text.indexOf(newText, first + 1) >= 0) return null; // ambiguous
  return text.slice(0, first) + oldText + text.slice(first + newText.length);
}

/** Last committed content of `filePath`, or null if not tracked / no VCS. */
export async function committedVersion(filePath: string): Promise<string | null> {
  let dir = dirname(filePath);
  while (true) {
    if (existsSync(join(dir, ".jj"))) {
      return run(["jj", "file", "show", "-r", "@-", "--", relative(dir, filePath)], dir);
    }
    if (existsSync(join(dir, ".git"))) {
      return run(["git", "show", `HEAD:${relative(dir, filePath)}`], dir);
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function run(cmd: string[], cwd: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out : null;
  } catch {
    return null;
  }
}
