// ============================================================
// CodeReviewView — the app-level Code Review screen.
//
// Left: the user's pull requests across every GitHub repo
// (Authored by me / Needs my review / Needs my team's review),
// with a search box that also accepts a pasted PR link.
// Right: the selected PR (see PRDetail).
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CodeReviewLists, CodeReviewPR } from "../../../../shared/ipc-types";
import { api } from "../../state/rpc-client";
import { useStore } from "../../state/store";
import { filterPRs, parsePRReference, prKey, shortAge, type PRRef } from "./code-review-helpers";
import { PRDetail } from "./PRDetail";
import { Avatar, ChevronDown, ChevronRight, PullRequestIcon, RefreshIcon, SearchIcon } from "./ui";

type SectionId = "authored" | "needsMyReview" | "needsTeamReview";

const SECTIONS: { id: SectionId; label: string; empty: string }[] = [
  { id: "authored", label: "Authored by me", empty: "No open pull requests" },
  { id: "needsMyReview", label: "Needs my review", empty: "Nothing waiting on you" },
  { id: "needsTeamReview", label: "Needs my team's review", empty: "Nothing waiting on your teams" },
];

const PAGE = 10;
const LIST_WIDTH = 320;

interface CodeReviewViewProps {
  isVisible: boolean;
  /**
   * "overlay" is the app-level view; "tab" is a Code Review pane tab. Only
   * the overlay follows "open this PR" requests from other views.
   */
  mode: "overlay" | "tab";
}

export function CodeReviewView({ isVisible, mode }: CodeReviewViewProps) {
  const [lists, setLists] = useState<CodeReviewLists | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<PRRef | null>(null);
  const [expanded, setExpanded] = useState<Record<SectionId, boolean>>({
    authored: true,
    needsMyReview: true,
    needsTeamReview: false,
  });
  const [shown, setShown] = useState<Record<SectionId, number>>({
    authored: PAGE,
    needsMyReview: PAGE,
    needsTeamReview: PAGE,
  });
  const searchRef = useRef<HTMLInputElement>(null);

  // Loads can overlap (view opens, then an action triggers a refresh). Only
  // the most recent request may update the list, so a slow earlier fetch
  // can't overwrite a newer, post-action one.
  const loadSeq = useRef(0);
  const load = useCallback(async (forceRefresh: boolean) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const next = await api.getCodeReviewLists(forceRefresh);
      if (seq === loadSeq.current) setLists(next);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLists((prev) => ({
        authored: prev?.authored ?? [],
        needsMyReview: prev?.needsMyReview ?? [],
        needsTeamReview: prev?.needsTeamReview ?? [],
        error: err instanceof Error ? err.message : String(err),
        fetchedAt: new Date().toISOString(),
      }));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  // Load when first shown and each time the view comes back (the backend
  // serves from a 60s cache, so flipping views is cheap).
  useEffect(() => {
    if (isVisible) void load(false);
  }, [isVisible, load]);

  // Another view (e.g. Progress) asked to show a specific PR. The overlay
  // takes it and clears it, so a Code Review tab opened later doesn't
  // replay it.
  const request = useStore((s) => (mode === "overlay" ? s.codeReviewRequest : null));
  useEffect(() => {
    if (!request) return;
    const ref = parsePRReference(request.url);
    if (ref) setSelected(ref);
    useStore.getState().consumeCodeReviewRequest();
  }, [request]);

  const authoredKeys = useMemo(
    () => new Set((lists?.authored ?? []).map((pr) => prKey(pr))),
    [lists],
  );

  // Select the first PR once the list arrives, so the view isn't empty.
  useEffect(() => {
    if (selected || !lists) return;
    const first = lists.authored[0] ?? lists.needsMyReview[0] ?? lists.needsTeamReview[0];
    if (first) setSelected({ owner: first.owner, repo: first.repo, number: first.number });
  }, [lists, selected]);

  const pasted = useMemo(() => parsePRReference(query), [query]);
  const filtered = useMemo(() => {
    const q = pasted ? "" : query;
    return {
      authored: filterPRs(lists?.authored ?? [], q),
      needsMyReview: filterPRs(lists?.needsMyReview ?? [], q),
      needsTeamReview: filterPRs(lists?.needsTeamReview ?? [], q),
    };
  }, [lists, query, pasted]);

  const selectedKey = selected ? prKey(selected) : null;
  const searching = query.trim().length > 0 && !pasted;

  const openPasted = () => {
    if (!pasted) return;
    setSelected(pasted);
    setQuery("");
  };

  const handleChanged = useCallback(() => {
    void load(true);
  }, [load]);

  return (
    <div className="flex h-full w-full min-w-0" style={{ backgroundColor: "var(--ctp-base)" }}>
      {/* ---- PR list ---- */}
      <aside
        className="flex shrink-0 flex-col border-r border-[var(--ctp-surface0)]"
        style={{ width: LIST_WIDTH, backgroundColor: "var(--ctp-crust)" }}
      >
        <div className="flex items-center justify-between px-4 pt-4 pb-3">
          <h1 className="text-[17px] font-semibold text-[var(--ctp-text)]" style={{ textShadow: "none" }}>
            Code Review
          </h1>
          <button
            type="button"
            title="Refresh"
            aria-label="Refresh pull requests"
            onClick={() => void load(true)}
            disabled={loading}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ctp-overlay2)] hover:bg-[var(--ctp-surface0)] hover:text-[var(--ctp-text)]"
          >
            <RefreshIcon spinning={loading} />
          </button>
        </div>

        <div className="px-3 pb-2">
          <label className="flex items-center gap-2 rounded-full border border-[var(--ctp-surface0)] bg-[var(--ctp-mantle)] px-3 py-1.5 text-[var(--ctp-overlay1)] focus-within:border-[var(--ctp-surface2)]">
            <SearchIcon />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") openPasted();
                if (e.key === "Escape") setQuery("");
              }}
              placeholder="Search or paste a PR link"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--ctp-text)] outline-none placeholder:text-[var(--ctp-overlay1)]"
            />
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
          {pasted && (
            <button
              type="button"
              onClick={openPasted}
              className="mb-2 flex w-full items-center gap-2 rounded-lg bg-[var(--ctp-surface0)] px-3 py-2.5 text-left text-[13px] text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)]"
            >
              <PullRequestIcon />
              <span className="truncate">
                Open {pasted.owner}/{pasted.repo} #{pasted.number}
              </span>
              <span className="ml-auto text-[11px] text-[var(--ctp-overlay1)]">↵</span>
            </button>
          )}

          {lists?.error && (
            <div className="mx-1 mb-3 rounded-md border border-[var(--ctp-red)]/40 bg-[var(--ctp-red)]/10 px-3 py-2 text-xs text-[var(--ctp-red)] whitespace-pre-wrap">
              {lists.error}
            </div>
          )}

          {!lists && loading && (
            <div className="px-3 py-6 text-[13px] text-[var(--ctp-overlay1)]">Loading pull requests…</div>
          )}

          {lists &&
            SECTIONS.map((section) => {
              const prs = filtered[section.id];
              // While searching, every section with hits is shown open.
              const isOpen = searching ? prs.length > 0 : expanded[section.id];
              if (searching && prs.length === 0) return null;
              const limit = searching ? prs.length : shown[section.id];
              return (
                <section key={section.id} className="mb-2">
                  <button
                    type="button"
                    onClick={() => setExpanded((e) => ({ ...e, [section.id]: !e[section.id] }))}
                    className="flex w-full items-center gap-1.5 px-2 py-2 text-left text-[13px] text-[var(--ctp-subtext0)] hover:text-[var(--ctp-text)]"
                  >
                    <span>{section.label}</span>
                    {prs.length > 0 && (
                      <span className="text-[12px] text-[var(--ctp-overlay1)]">{prs.length}</span>
                    )}
                    <span className="text-[var(--ctp-overlay1)]">
                      {isOpen ? <ChevronDown /> : <ChevronRight />}
                    </span>
                  </button>
                  {isOpen && (
                    <div className="flex flex-col gap-0.5">
                      {prs.length === 0 && (
                        <div className="px-2 pb-2 text-[12px] text-[var(--ctp-overlay0)]">{section.empty}</div>
                      )}
                      {prs.slice(0, limit).map((pr) => (
                        <PRRow
                          key={`${section.id}:${prKey(pr)}`}
                          pr={pr}
                          showAuthor={section.id !== "authored"}
                          selected={selectedKey === prKey(pr)}
                          onSelect={() => setSelected({ owner: pr.owner, repo: pr.repo, number: pr.number })}
                        />
                      ))}
                      {prs.length > limit && (
                        <button
                          type="button"
                          onClick={() => setShown((s) => ({ ...s, [section.id]: s[section.id] + PAGE * 2 }))}
                          className="px-2 py-1.5 text-left text-[13px] text-[var(--ctp-overlay1)] hover:text-[var(--ctp-text)]"
                        >
                          Show more
                        </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })}

          {searching && SECTIONS.every((s) => filtered[s.id].length === 0) && (
            <div className="px-3 py-6 text-[13px] text-[var(--ctp-overlay1)]">
              No matching pull requests. Paste a PR link to open any PR.
            </div>
          )}
        </div>
      </aside>

      {/* ---- Selected PR ---- */}
      <main className="min-w-0 flex-1">
        {selected ? (
          <PRDetail
            key={prKey(selected)}
            pr={selected}
            isVisible={isVisible}
            listedAsMine={authoredKeys.has(prKey(selected))}
            onChanged={handleChanged}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[var(--ctp-overlay1)]">
            <PullRequestIcon size={28} />
            <div className="text-sm">{loading ? "Loading…" : "Select a pull request"}</div>
            <div className="text-xs text-[var(--ctp-overlay0)]">Or paste a PR link into the search box.</div>
          </div>
        )}
      </main>
    </div>
  );
}

function PRRow({
  pr,
  selected,
  showAuthor,
  onSelect,
}: {
  pr: CodeReviewPR;
  selected: boolean;
  showAuthor: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      title={`${pr.owner}/${pr.repo} #${pr.number}\n${pr.title}`}
      className={[
        "w-full rounded-lg px-2.5 py-2 text-left transition-colors",
        selected ? "bg-[var(--ctp-surface0)]" : "hover:bg-[var(--ctp-surface0)]/50",
      ].join(" ")}
    >
      <div
        className="text-[13px] leading-[1.35] text-[var(--ctp-text)]"
        style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}
      >
        {pr.isDraft && <span className="mr-1 text-[var(--ctp-overlay1)]">[Draft]</span>}
        {pr.title}
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--ctp-overlay1)]">
        {showAuthor && <Avatar login={pr.author} size={14} />}
        <span className="min-w-0 truncate">
          {showAuthor ? `${pr.author} · ` : ""}
          {pr.repo} #{pr.number}
        </span>
        <span className="shrink-0">· {shortAge(pr.updatedAt)}</span>
      </div>
    </button>
  );
}
