import { describe, expect, test } from "bun:test";
import type { CodeReviewPR } from "../../../../shared/ipc-types";
import {
  filterPRs,
  focusWhenReady,
  parseDiffGitHeader,
  parsePRReference,
  parseUnifiedDiff,
  shortAge,
  unquoteGitPath,
} from "./code-review-helpers";
import { renderPRMarkdown } from "./pr-markdown";

describe("parsePRReference", () => {
  test("accepts PR URLs, including sub-pages", () => {
    expect(parsePRReference("https://github.com/MattFlower/tempest/pull/45")).toEqual({
      owner: "MattFlower",
      repo: "tempest",
      number: 45,
    });
    expect(parsePRReference(" github.com/o/r.js/pull/3/files ")).toEqual({ owner: "o", repo: "r.js", number: 3 });
  });
  test("accepts owner/repo#N", () => {
    expect(parsePRReference("o/r#12")).toEqual({ owner: "o", repo: "r", number: 12 });
  });
  test("rejects plain search text", () => {
    expect(parsePRReference("sweep 2026")).toBeNull();
    expect(parsePRReference("https://github.com/o/r/issues/4")).toBeNull();
  });
});

describe("filterPRs", () => {
  const prs: CodeReviewPR[] = [
    { owner: "o", repo: "alpha", number: 1, title: "Fix login", url: "", author: "ann", isDraft: false, createdAt: "", updatedAt: "" },
    { owner: "o", repo: "beta", number: 22, title: "Add search", url: "", author: "ben", isDraft: false, createdAt: "", updatedAt: "" },
  ];
  test("matches every term across title, repo, number and author", () => {
    expect(filterPRs(prs, "")).toHaveLength(2);
    expect(filterPRs(prs, "beta search").map((p) => p.number)).toEqual([22]);
    expect(filterPRs(prs, "#1").map((p) => p.number)).toEqual([1]);
    expect(filterPRs(prs, "ANN").map((p) => p.number)).toEqual([1]);
  });
});

describe("shortAge", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  test("formats compact ages", () => {
    expect(shortAge("2026-11-29T11:59:30Z", now)).toBe("now");
    expect(shortAge("2026-11-29T11:55:00Z", now)).toBe("5m");
    expect(shortAge("2026-11-29T09:00:00Z", now)).toBe("3h");
    expect(shortAge("2026-11-27T12:00:00Z", now)).toBe("2d");
    expect(shortAge("2026-11-08T12:00:00Z", now)).toBe("3w");
    expect(shortAge("garbage", now)).toBe("");
  });
});

describe("parseUnifiedDiff", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 111..222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,3 @@ function x() {",
    " keep",
    "-old",
    "+new",
    "--- not a header, a removed line starting with dashes",
    "\\ No newline at end of file",
    "diff --git a/new.md b/new.md",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.md",
    "@@ -0,0 +1 @@",
    "+hello",
    "diff --git a/gone.txt b/gone.txt",
    "deleted file mode 100644",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
    "diff --git a/old/name.ts b/new/name.ts",
    "similarity index 100%",
    "rename from old/name.ts",
    "rename to new/name.ts",
    "diff --git a/img.png b/img.png",
    "Binary files a/img.png and b/img.png differ",
    "",
  ].join("\n");

  const files = parseUnifiedDiff(diff);

  test("splits files and detects status", () => {
    expect(files.map((f) => [f.path, f.status, f.binary])).toEqual([
      ["src/a.ts", "modified", false],
      ["new.md", "added", false],
      ["gone.txt", "deleted", false],
      ["new/name.ts", "renamed", false],
      ["img.png", "modified", true],
    ]);
    expect(files[3]!.oldPath).toBe("old/name.ts");
  });

  test("counts lines and numbers them from the hunk header", () => {
    const a = files[0]!;
    expect(a.additions).toBe(1);
    expect(a.deletions).toBe(2);
    expect(a.lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([
      ["hunk", undefined, undefined],
      ["context", 1, 1],
      ["del", 2, undefined],
      ["add", undefined, 2],
      ["del", 3, undefined],
      ["meta", undefined, undefined],
    ]);
  });
});

describe("paths with spaces", () => {
  test("diff --git headers split correctly", () => {
    expect(parseDiffGitHeader("diff --git a/my dir/a b.txt b/my dir/a b.txt")).toEqual({
      oldPath: "my dir/a b.txt",
      newPath: "my dir/a b.txt",
    });
    expect(parseDiffGitHeader("diff --git a/old name.ts b/new name.ts")).toEqual({
      oldPath: "old name.ts",
      newPath: "new name.ts",
    });
    expect(parseDiffGitHeader('diff --git "a/t\\303\\251.txt" "b/t\\303\\251.txt"')).toEqual({
      oldPath: "té.txt",
      newPath: "té.txt",
    });
  });

  test("mode-only changes, binaries and tab-terminated ---/+++ paths", () => {
    const files = parseUnifiedDiff(
      [
        "diff --git a/run me.sh b/run me.sh",
        "old mode 100644",
        "new mode 100755",
        "diff --git a/my img.png b/my img.png",
        "Binary files a/my img.png and b/my img.png differ",
        "diff --git a/a b.md b/a b.md",
        "--- a/a b.md\t",
        "+++ b/a b.md\t",
        "@@ -1 +1 @@",
        "-x",
        "+y",
      ].join("\n"),
    );
    expect(files.map((f) => [f.path, f.status, f.binary, f.lines.length])).toEqual([
      ["run me.sh", "modified", false, 0],
      ["my img.png", "modified", true, 0],
      ["a b.md", "modified", false, 3],
    ]);
  });

  test("a rename with no content change", () => {
    const [f] = parseUnifiedDiff(
      ["diff --git a/x/old.ts b/y/new.ts", "similarity index 100%", "rename from x/old.ts", "rename to y/new.ts"].join("\n"),
    );
    expect(f).toMatchObject({ path: "y/new.ts", oldPath: "x/old.ts", status: "renamed", additions: 0, lines: [] });
  });
});

describe("renderPRMarkdown", () => {
  test("escapes raw HTML and drops HTML comments", () => {
    const html = renderPRMarkdown("<!-- BOT MARKER -->\n<script>alert(1)</script>\n\n**hi**");
    expect(html).not.toContain("BOT MARKER");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<strong>hi</strong>");
  });

  test("never emits <img>; images become links", () => {
    const html = renderPRMarkdown('![tracker "pixel"](https://evil.example/p.gif) and ![](relative.png)');
    expect(html).not.toContain("<img");
    expect(html).toContain('<a class="cr-image-link" href="https://evil.example/p.gif"');
    expect(html).toContain("tracker &quot;pixel&quot;");
    expect(html).toContain('<span class="cr-image-link">');
  });

  test("renders task lists as disabled checkboxes", () => {
    const html = renderPRMarkdown("- [x] done\n- [ ] todo");
    expect(html).toContain('<input type="checkbox" disabled checked>');
    expect(html).toContain('<input type="checkbox" disabled>');
  });

  test("does not link javascript: URLs", () => {
    expect(renderPRMarkdown("[x](javascript:alert(1))")).not.toContain("href=\"javascript:");
  });
});

describe("quoted paths", () => {
  test("unquoteGitPath decodes C escapes and UTF-8 octal bytes", () => {
    expect(unquoteGitPath('"caf\\303\\251.md"')).toBe("café.md");
    expect(unquoteGitPath('"tab\\there \\"q\\" back\\\\slash"')).toBe('tab\there "q" back\\slash');
    expect(unquoteGitPath("plain path.txt")).toBe("plain path.txt");
  });

  test("headers with only one side quoted", () => {
    expect(parseDiffGitHeader('diff --git a/plain.txt "b/caf\\303\\251.txt"')).toEqual({
      oldPath: "plain.txt",
      newPath: "café.txt",
    });
    expect(parseDiffGitHeader('diff --git "a/tab\\there" b/plain')).toEqual({ oldPath: "tab\there", newPath: "plain" });
    // A quoted path that itself contains '" "'.
    expect(parseDiffGitHeader('diff --git "a/x\\" \\"y" "b/x\\" \\"y"')!.newPath).toBe('x" "y');
  });

  test("quoted paths in ---/+++ and rename lines, and copies", () => {
    const files = parseUnifiedDiff(
      [
        'diff --git "a/caf\\303\\251.md" "b/caf\\303\\251.md"',
        'new file mode 100644',
        "--- /dev/null",
        '+++ "b/caf\\303\\251.md"',
        "@@ -0,0 +1 @@",
        "+hi",
        'diff --git a/old.txt "b/n\\303\\251w.txt"',
        "similarity index 100%",
        "rename from old.txt",
        'rename to "n\\303\\251w.txt"',
        "diff --git a/src.ts b/copy.ts",
        "similarity index 100%",
        "copy from src.ts",
        "copy to copy.ts",
      ].join("\n"),
    );
    expect(files.map((f) => [f.path, f.oldPath, f.status])).toEqual([
      ["café.md", undefined, "added"],
      ["néw.txt", "old.txt", "renamed"],
      ["copy.ts", "src.ts", "copied"],
    ]);
  });
});

describe("focusWhenReady", () => {
  function harness(opts: { hasTab?: boolean; here?: boolean } = {}) {
    const state = { hasTab: opts.hasTab ?? false, here: opts.here ?? true };
    const listeners = new Set<() => void>();
    let timerFn: (() => void) | null = null;
    let focused = 0;
    const cancel = focusWhenReady({
      hasTab: () => state.hasTab,
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      stillHere: () => state.here,
      focus: () => focused++,
      setTimer: (fn) => {
        timerFn = fn;
        return 1;
      },
      clearTimer: () => {
        timerFn = null;
      },
    });
    const emit = () => [...listeners].forEach((l) => l());
    return {
      state,
      emit,
      cancel,
      fireTimer: () => timerFn?.(),
      get focused() {
        return focused;
      },
      get listening() {
        return listeners.size;
      },
    };
  }

  test("focuses at once when the tab already exists", () => {
    const h = harness({ hasTab: true });
    expect(h.focused).toBe(1);
    expect(h.listening).toBe(0);
  });

  test("focuses when the tab arrives later, then stops listening", () => {
    const h = harness();
    h.emit();
    expect(h.focused).toBe(0);
    h.state.hasTab = true;
    h.emit();
    h.emit();
    expect(h.focused).toBe(1);
    expect(h.listening).toBe(0);
  });

  test("does nothing if the user leaves before the tab arrives", () => {
    const h = harness();
    h.state.here = false;
    h.emit();
    h.state.hasTab = true;
    h.emit();
    expect(h.focused).toBe(0);
    expect(h.listening).toBe(0);
  });

  test("gives up silently on timeout, and on cancel (unmount)", () => {
    const timedOut = harness();
    timedOut.fireTimer();
    timedOut.state.hasTab = true;
    timedOut.emit();
    expect(timedOut.focused).toBe(0);
    expect(timedOut.listening).toBe(0);

    const cancelled = harness();
    cancelled.cancel();
    cancelled.state.hasTab = true;
    cancelled.emit();
    expect(cancelled.focused).toBe(0);
  });

  test("never starts if the user already left", () => {
    const h = harness({ here: false, hasTab: true });
    expect(h.focused).toBe(0);
    expect(h.listening).toBe(0);
  });
});
