// Line-level changes between a baseline and the current text, in the
// shape a gutter needs: ranges of the *current* file, plus the baseline
// lines each range replaced. React/Monaco-free so it can be unit tested.

import { diffLines } from "diff";

export interface LineChange {
  kind: "added" | "modified" | "deleted";
  /** 1-based first line in the current text. For "deleted", the line the removal sits above (or the last line). */
  startLine: number;
  /** Inclusive. Equal to startLine for "deleted". */
  endLine: number;
  /** Baseline lines this change replaced (empty for "added"). */
  oldLines: string[];
}

function splitLines(value: string): string[] {
  const lines = value.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function computeLineChanges(baseline: string, current: string): LineChange[] {
  const parts = diffLines(baseline, current);
  const changes: LineChange[] = [];
  const totalLines = Math.max(1, splitLines(current).length);
  let line = 1;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const lines = splitLines(part.value);
    if (part.removed) {
      const next = parts[i + 1];
      if (next?.added) {
        const added = splitLines(next.value);
        changes.push({ kind: "modified", startLine: line, endLine: line + added.length - 1, oldLines: lines });
        line += added.length;
        i += 1;
      } else {
        const at = Math.min(line, totalLines);
        changes.push({ kind: "deleted", startLine: at, endLine: at, oldLines: lines });
      }
    } else if (part.added) {
      changes.push({ kind: "added", startLine: line, endLine: line + lines.length - 1, oldLines: [] });
      line += lines.length;
    } else {
      line += lines.length;
    }
  }
  return changes;
}

export function summarizeChanges(changes: LineChange[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const c of changes) {
    if (c.kind !== "deleted") added += c.endLine - c.startLine + 1;
    removed += c.oldLines.length;
  }
  return { added, removed };
}
