// ============================================================
// Code Review — pure helpers (PR references, diff parsing,
// list filtering, relative time). Kept free of React so they
// can be unit tested.
// ============================================================

import type { CodeReviewPR } from "../../../../shared/ipc-types";

export interface PRRef {
  owner: string;
  repo: string;
  number: number;
}

export function prKey(pr: PRRef): string {
  return `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
}

/**
 * Parse something the user pasted into the search box into a PR reference:
 * a github.com pull URL (any sub-page) or `owner/repo#123`.
 */
export function parsePRReference(text: string): PRRef | null {
  const t = text.trim();
  const url = t.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i);
  if (url) return { owner: url[1]!, repo: url[2]!, number: parseInt(url[3]!, 10) };
  const short = t.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
  if (short) return { owner: short[1]!, repo: short[2]!, number: parseInt(short[3]!, 10) };
  return null;
}

export function filterPRs(prs: CodeReviewPR[], query: string): CodeReviewPR[] {
  const q = query.trim().toLowerCase();
  if (!q) return prs;
  const terms = q.split(/\s+/);
  return prs.filter((pr) => {
    const hay = `${pr.title} ${pr.owner}/${pr.repo} #${pr.number} ${pr.author}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
}

/** Compact age like Codex's list: "now", "5m", "3h", "2d", "4w", "Mar 3". */
export function shortAge(iso: string, now: number = Date.now()): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const sec = Math.max(0, Math.floor((now - t) / 1000));
  if (sec < 60) return "now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d`;
  if (day < 35) return `${Math.floor(day / 7)}w`;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(t));
}

// ------------------------------------------------------------
// Unified diff parsing (output of `gh pr diff`)
// ------------------------------------------------------------

export type DiffLineKind = "add" | "del" | "context" | "hunk" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffFile {
  /** Display path (the new path; the old one for deletions). */
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed" | "copied";
  binary: boolean;
  additions: number;
  deletions: number;
  lines: DiffLine[];
}

const C_ESCAPES: Record<string, number> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92,
};

/**
 * Decode a path git wrote C-quoted: `"…"` with `\t`, `\"`, `\\` and
 * octal bytes (`\303\251` is "é" under the default core.quotePath).
 * Unquoted paths are returned unchanged.
 */
export function unquoteGitPath(p: string): string {
  if (p.length < 2 || p[0] !== '"' || p[p.length - 1] !== '"') return p;
  const body = p.slice(1, -1);
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  let i = 0;
  while (i < body.length) {
    const slash = body.indexOf("\\", i);
    const literalEnd = slash < 0 ? body.length : slash;
    if (literalEnd > i) bytes.push(...encoder.encode(body.slice(i, literalEnd)));
    if (slash < 0) break;
    const oct = body.slice(slash + 1, slash + 4).match(/^[0-7]{1,3}/);
    if (oct) {
      bytes.push(parseInt(oct[0], 8) & 0xff);
      i = slash + 1 + oct[0].length;
      continue;
    }
    const next = body[slash + 1];
    if (next !== undefined && next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next]!);
      i = slash + 2;
    } else {
      bytes.push(92);
      i = slash + 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Unquote, then drop git's `a/` / `b/` side prefix. */
function cleanPath(p: string): string {
  return unquoteGitPath(p).replace(/^[ab]\//, "");
}

/** End index (exclusive) of the quoted token starting at `start`, or -1. */
function quotedTokenEnd(s: string, start: number): number {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i + 1;
  }
  return -1;
}

/**
 * Paths from a `diff --git a/<old> b/<new>` header. Either side may be
 * C-quoted (git quotes paths with special characters), and unquoted paths
 * may contain spaces, so the header can't just be split on whitespace.
 */
export function parseDiffGitHeader(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice("diff --git ".length);

  if (rest.startsWith('"')) {
    const end = quotedTokenEnd(rest, 0);
    if (end < 0 || rest[end] !== " ") return null;
    return { oldPath: cleanPath(rest.slice(0, end)), newPath: cleanPath(rest.slice(end + 1)) };
  }

  if (!rest.startsWith("a/")) return null;

  // An unquoted path never contains `"` (git would have quoted it), so the
  // first quote starts a quoted new path.
  const quote = rest.indexOf('"');
  if (quote > 0) {
    if (rest[quote - 1] !== " ") return null;
    return { oldPath: cleanPath(rest.slice(0, quote - 1)), newPath: cleanPath(rest.slice(quote)) };
  }

  // Both unquoted. When old and new are the same path (everything but
  // renames and copies) the halves are equal, which pins the split exactly.
  if (rest.length % 2 === 1) {
    const half = (rest.length - 1) / 2;
    const a = rest.slice(0, half);
    const b = rest.slice(half + 1);
    if (rest[half] === " " && b.startsWith("b/") && a.slice(2) === b.slice(2)) {
      return { oldPath: a.slice(2), newPath: b.slice(2) };
    }
  }
  const at = rest.lastIndexOf(" b/");
  if (at < 0) return null;
  return { oldPath: rest.slice(2, at), newPath: rest.slice(at + 3) };
}

/** A path from a `---` / `+++` line (git appends a tab when it contains spaces). */
function markerPath(line: string): string | null {
  const p = line.slice(4).replace(/\t$/, "");
  return p === "/dev/null" ? null : cleanPath(p);
}

export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;

  const lines = diff.split("\n");
  // A trailing newline produces one empty element that isn't a diff line.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const header = parseDiffGitHeader(line);
      cur = {
        path: header?.newPath ?? line.slice(11),
        oldPath: header?.oldPath,
        status: "modified",
        binary: false,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;

    if (!inHunk || line.startsWith("@@")) {
      if (line.startsWith("new file mode")) cur.status = "added";
      else if (line.startsWith("deleted file mode")) cur.status = "deleted";
      else if (line.startsWith("rename from ")) {
        cur.status = "renamed";
        cur.oldPath = unquoteGitPath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        cur.path = unquoteGitPath(line.slice("rename to ".length));
      } else if (line.startsWith("copy from ")) {
        cur.status = "copied";
        cur.oldPath = unquoteGitPath(line.slice("copy from ".length));
      } else if (line.startsWith("copy to ")) {
        cur.path = unquoteGitPath(line.slice("copy to ".length));
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        cur.binary = true;
      } else if (line.startsWith("--- ")) {
        const p = markerPath(line);
        if (p) cur.oldPath = p;
      } else if (line.startsWith("+++ ")) {
        const p = markerPath(line);
        if (p) cur.path = p;
      }
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        oldNo = parseInt(hunk[1]!, 10);
        newNo = parseInt(hunk[2]!, 10);
        inHunk = true;
        cur.lines.push({ kind: "hunk", text: line });
      }
      continue;
    }

    const c = line[0];
    if (c === "+") {
      cur.lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
      cur.additions++;
    } else if (c === "-") {
      cur.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
      cur.deletions++;
    } else if (c === "\\") {
      cur.lines.push({ kind: "meta", text: line });
    } else {
      cur.lines.push({ kind: "context", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }

  for (const f of files) {
    if (f.status === "deleted" && f.oldPath) f.path = f.oldPath;
    if (f.status !== "renamed" && f.status !== "copied" && f.oldPath === f.path) f.oldPath = undefined;
  }
  return files;
}

// ------------------------------------------------------------
// Focusing an agent's tab once it appears
// ------------------------------------------------------------

export interface FocusWhenReadyDeps {
  /** The agent's tab exists in the webview's pane trees. */
  hasTab(): boolean;
  /** Subscribe to store changes; returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** The user is still looking at the PR the agent was started from. */
  stillHere(): boolean;
  focus(): void;
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Focus an agent's tab as soon as it shows up, but only while the user is
 * still on the PR they launched it from. The backend pushes the tab just
 * before the launch call returns, and the push is applied asynchronously,
 * so it may not exist yet. Gives up silently after `timeoutMs` or as soon
 * as the user moves on. Returns a cancel function (call it on unmount).
 */
export function focusWhenReady(deps: FocusWhenReadyDeps): () => void {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const noop = () => {};

  if (!deps.stillHere()) return noop;
  if (deps.hasTab()) {
    deps.focus();
    return noop;
  }

  let done = false;
  let unsubscribe: () => void = noop;
  const cancel = () => {
    if (done) return;
    done = true;
    unsubscribe();
    clearTimer(timer);
  };
  unsubscribe = deps.subscribe(() => {
    if (done) return;
    if (!deps.stillHere()) {
      cancel();
    } else if (deps.hasTab()) {
      cancel();
      deps.focus();
    }
  });
  const timer = setTimer(cancel, deps.timeoutMs ?? 5_000);
  return cancel;
}
