// ============================================================
// PRChanges — the Changes tab: a file list and the PR's
// unified diff (from `gh pr diff`), one collapsible card per
// file. Large files start collapsed so a huge PR stays fast.
// ============================================================

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../state/rpc-client";
import { parseUnifiedDiff, type DiffFile, type PRRef } from "./code-review-helpers";
import { ChevronDown, ChevronRight } from "./ui";

/** Files with more diff lines than this start collapsed. */
const AUTO_COLLAPSE_LINES = 400;

const STATUS_LABEL: Record<DiffFile["status"], { text: string; color: string } | null> = {
  modified: null,
  added: { text: "Added", color: "var(--ctp-green)" },
  deleted: { text: "Deleted", color: "var(--ctp-red)" },
  renamed: { text: "Renamed", color: "var(--ctp-blue)" },
  copied: { text: "Copied", color: "var(--ctp-blue)" },
};

export function PRChanges({ pr, headOid }: { pr: PRRef; headOid: string }) {
  const [diff, setDiff] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Re-fetch when the head commit moves (new pushes).
  useEffect(() => {
    let cancelled = false;
    setError(null);
    api
      .getCodeReviewDiff(pr)
      .then((res) => {
        if (cancelled) return;
        if ("error" in res) setError(res.error);
        else setDiff(res.diff);
      })
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [pr, headOid]);

  const files = useMemo(() => (diff === null ? [] : parseUnifiedDiff(diff)), [diff]);
  const fileRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  if (error) {
    return (
      <div className="flex h-full items-center justify-center px-8 text-center">
        <div className="max-w-md">
          <div className="mb-2 text-sm text-[var(--ctp-red)]">Couldn't load the diff</div>
          <div className="whitespace-pre-wrap text-xs text-[var(--ctp-overlay1)]">{error}</div>
        </div>
      </div>
    );
  }
  if (diff === null) {
    return <div className="flex h-full items-center justify-center text-sm text-[var(--ctp-overlay1)]">Loading diff…</div>;
  }
  if (files.length === 0) {
    return <div className="flex h-full items-center justify-center text-sm text-[var(--ctp-overlay1)]">No changes</div>;
  }

  const isCollapsed = (f: DiffFile) => collapsed[f.path] ?? f.lines.length > AUTO_COLLAPSE_LINES;

  return (
    <div className="flex h-full min-h-0">
      {/* File list */}
      <nav className="w-[260px] shrink-0 overflow-y-auto border-r border-[var(--ctp-surface0)] py-2 pb-40">
        <div className="px-4 pb-2 text-[12px] text-[var(--ctp-overlay1)]">
          {files.length} file{files.length === 1 ? "" : "s"} changed
        </div>
        {files.map((f) => {
          const slash = f.path.lastIndexOf("/");
          return (
            <button
              key={f.path}
              type="button"
              title={f.path}
              onClick={() => {
                setCollapsed((c) => ({ ...c, [f.path]: false }));
                fileRefs.current.get(f.path)?.scrollIntoView({ block: "start" });
              }}
              className="flex w-full items-center gap-2 px-4 py-1 text-left text-[12.5px] hover:bg-[var(--ctp-surface0)]/50"
            >
              <span className="min-w-0 flex-1 truncate">
                <span className="text-[var(--ctp-text)]">{f.path.slice(slash + 1)}</span>
                {slash > 0 && <span className="ml-1.5 text-[var(--ctp-overlay1)]">{f.path.slice(0, slash)}</span>}
              </span>
              <DiffCounts file={f} />
            </button>
          );
        })}
      </nav>

      {/* Diffs */}
      <div className="min-w-0 flex-1 overflow-y-auto px-5 pt-4 pb-40">
        {files.map((f) => (
          <div
            key={f.path}
            ref={(el) => {
              if (el) fileRefs.current.set(f.path, el);
              else fileRefs.current.delete(f.path);
            }}
            className="mb-4 overflow-hidden rounded-lg border border-[var(--ctp-surface0)]"
          >
            <button
              type="button"
              onClick={() => setCollapsed((c) => ({ ...c, [f.path]: !isCollapsed(f) }))}
              className="sticky top-0 z-10 flex w-full items-center gap-2 border-b border-[var(--ctp-surface0)] px-3 py-2 text-left"
              style={{ backgroundColor: "var(--ctp-mantle)" }}
            >
              <span className="text-[var(--ctp-overlay1)]">
                {isCollapsed(f) ? <ChevronRight /> : <ChevronDown />}
              </span>
              <span className="min-w-0 truncate font-mono text-[12.5px] text-[var(--ctp-text)]">
                {(f.status === "renamed" || f.status === "copied") && f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
              </span>
              {STATUS_LABEL[f.status] && (
                <span className="shrink-0 text-[11px]" style={{ color: STATUS_LABEL[f.status]!.color }}>
                  {STATUS_LABEL[f.status]!.text}
                </span>
              )}
              <span className="ml-auto shrink-0">
                <DiffCounts file={f} />
              </span>
            </button>
            {!isCollapsed(f) &&
              (f.binary ? (
                <div className="px-4 py-3 text-xs text-[var(--ctp-overlay1)]">Binary file not shown</div>
              ) : f.lines.length === 0 ? (
                <div className="px-4 py-3 text-xs text-[var(--ctp-overlay1)]">No content changes</div>
              ) : (
                <FileDiff file={f} />
              ))}
            {isCollapsed(f) && f.lines.length > AUTO_COLLAPSE_LINES && collapsed[f.path] === undefined && (
              <div className="px-4 py-2 text-xs text-[var(--ctp-overlay1)]">
                Large diff ({f.lines.length.toLocaleString()} lines) — click the header to show it.
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function DiffCounts({ file }: { file: DiffFile }) {
  return (
    <span className="shrink-0 font-mono text-[11.5px]">
      {file.additions > 0 && <span className="text-[var(--ctp-green)]">+{file.additions}</span>}
      {file.deletions > 0 && <span className="ml-1 text-[var(--ctp-red)]">−{file.deletions}</span>}
    </span>
  );
}

const LINE_BG: Record<string, string> = {
  add: "color-mix(in srgb, var(--ctp-green) 13%, transparent)",
  del: "color-mix(in srgb, var(--ctp-red) 13%, transparent)",
  hunk: "color-mix(in srgb, var(--ctp-blue) 8%, transparent)",
};

const FileDiff = memo(function FileDiff({ file }: { file: DiffFile }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse font-mono text-[12px] leading-[1.55]">
        <tbody>
          {file.lines.map((line, i) => {
            if (line.kind === "hunk") {
              return (
                <tr key={i} style={{ backgroundColor: LINE_BG.hunk }}>
                  <td colSpan={3} className="px-3 py-0.5 text-[var(--ctp-overlay2)]">
                    {line.text}
                  </td>
                </tr>
              );
            }
            if (line.kind === "meta") {
              return (
                <tr key={i}>
                  <td colSpan={3} className="px-3 text-[var(--ctp-overlay1)] italic">
                    {line.text}
                  </td>
                </tr>
              );
            }
            const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
            return (
              <tr key={i} style={{ backgroundColor: LINE_BG[line.kind] }}>
                <td className="w-[1%] select-none whitespace-nowrap px-2 text-right text-[var(--ctp-overlay0)]">
                  {line.oldNo ?? ""}
                </td>
                <td className="w-[1%] select-none whitespace-nowrap px-2 text-right text-[var(--ctp-overlay0)]">
                  {line.newNo ?? ""}
                </td>
                <td className="whitespace-pre pr-4 text-[var(--ctp-text)]">
                  <span className="select-none text-[var(--ctp-overlay1)]">{sign}</span>
                  {line.text}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});
