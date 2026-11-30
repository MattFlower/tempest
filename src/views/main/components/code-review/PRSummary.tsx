// ============================================================
// PRSummary — the Summary tab: state, title, author and
// branches, the rendered description, and a sidebar with
// reviewers, checks, labels and the local workspace.
//
// For the user's own PRs that are checked out in a workspace,
// it also hosts the review-reply monitor (an agent drafts
// replies to new review comments; see pr-monitor.ts).
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CodeReviewCheck,
  CodeReviewDetail,
  CodeReviewReviewer,
  PRDraftSummary,
} from "../../../../shared/ipc-types";
import { api, onPRDraftsChanged } from "../../state/rpc-client";
import { useStore } from "../../state/store";
import { DraftCard } from "../pr/DraftCard";
import { shortAge } from "./code-review-helpers";
import { PRMarkdown } from "./PRMarkdown";
import { ArrowRight, Avatar, PlusIcon, StatePill } from "./ui";

type ActionRunner = (
  label: string,
  action: () => Promise<{ ok: true } | { ok: false; error: string }>,
  done?: string,
) => Promise<boolean>;

interface Props {
  detail: CodeReviewDetail;
  isMine: boolean;
  onAction: ActionRunner;
}

export function PRSummary({ detail, isMine, onAction }: Props) {
  // The review-reply monitor only applies to the user's own checked-out PRs.
  const workspacePath = isMine ? (detail.local?.workspacePath ?? null) : null;
  // One copy of the monitor state, shared by the toggle and the draft list.
  const monitor = useMonitor(detail.number, workspacePath);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[1100px] gap-10 px-8 pt-7 pb-40">
        {/* ---- Main column ---- */}
        <article className="min-w-0 flex-1">
          <div className="mb-3 flex items-center gap-3">
            <StatePill state={detail.state} />
            <span className="text-[13px] text-[var(--ctp-subtext0)]">
              {detail.repo} #{detail.number}
            </span>
          </div>

          <h1
            className="mb-3 text-[26px] font-semibold leading-tight text-[var(--ctp-text)]"
            style={{ textShadow: "none" }}
          >
            {detail.title}
          </h1>

          <div className="mb-7 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[var(--ctp-subtext0)]">
            <Avatar login={detail.author} size={22} />
            <span className="text-[var(--ctp-text)]">{detail.author}</span>
            <span className="text-[var(--ctp-overlay1)]" title={new Date(detail.createdAt).toLocaleString()}>
              {ageWords(detail.createdAt)}
            </span>
            <span className="text-[var(--ctp-overlay0)]">·</span>
            <BranchName name={detail.headRefName} />
            <span className="text-[var(--ctp-overlay1)]">
              <ArrowRight size={13} />
            </span>
            <BranchName name={detail.baseRefName} />
          </div>

          {workspacePath && <ReplyDrafts monitor={monitor} />}

          <PRMarkdown source={detail.body} />
        </article>

        {/* ---- Sidebar ---- */}
        <aside className="w-[280px] shrink-0 pt-1">
          <Reviewers detail={detail} onAction={onAction} />
          <Divider />
          <Checks checks={detail.checks} url={detail.url} />
          {detail.labels.length > 0 && (
            <>
              <Divider />
              <SidebarHeading>Labels</SidebarHeading>
              <div className="flex flex-wrap gap-1.5">
                {detail.labels.map((l) => (
                  <span
                    key={l.name}
                    className="rounded-full px-2 py-0.5 text-[12px]"
                    style={{
                      color: l.color ? `#${l.color}` : "var(--ctp-subtext1)",
                      backgroundColor: l.color ? `#${l.color}22` : "var(--ctp-surface0)",
                      border: `1px solid ${l.color ? `#${l.color}55` : "var(--ctp-surface1)"}`,
                    }}
                  >
                    {l.name}
                  </span>
                ))}
              </div>
            </>
          )}
          <Divider />
          <LocalWorkspace detail={detail} />
          {workspacePath && (
            <>
              <Divider />
              <ReplyMonitorToggle detail={detail} workspacePath={workspacePath} monitor={monitor} />
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

function ageWords(iso: string): string {
  const a = shortAge(iso);
  if (!a) return "";
  if (a === "now") return "just now";
  return /\d$/.test(a) ? `on ${a}` : `${a} ago`;
}

function BranchName({ name }: { name: string }) {
  return (
    <span
      className="max-w-[260px] truncate font-mono text-[12.5px] text-[var(--ctp-subtext1)]"
      title={name}
    >
      {name}
    </span>
  );
}

function Divider() {
  return <div className="my-4 h-px bg-[var(--ctp-surface0)]" />;
}

function SidebarHeading({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between text-[13px] text-[var(--ctp-subtext0)]">
      <span>{children}</span>
      {action}
    </div>
  );
}

// ------------------------------------------------------------
// Reviewers
// ------------------------------------------------------------

const REVIEW_STATE: Record<CodeReviewReviewer["state"], { label: string; color: string }> = {
  approved: { label: "Approved", color: "var(--ctp-green)" },
  changes_requested: { label: "Changes requested", color: "var(--ctp-red)" },
  commented: { label: "Commented", color: "var(--ctp-subtext0)" },
  dismissed: { label: "Dismissed", color: "var(--ctp-overlay1)" },
  requested: { label: "Awaiting review", color: "var(--ctp-yellow)" },
};

function Reviewers({ detail, onAction }: { detail: CodeReviewDetail; onAction: ActionRunner }) {
  const [adding, setAdding] = useState(false);
  const [login, setLogin] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding]);
  const canEdit = detail.state === "open" || detail.state === "draft";

  const submit = async () => {
    const who = login.trim();
    if (!who) return;
    const ok = await onAction(
      "reviewer",
      () => api.addCodeReviewReviewer(detail, who),
      `Requested a review from ${who}.`,
    );
    if (ok) {
      setLogin("");
      setAdding(false);
    }
  };

  return (
    <section>
      <SidebarHeading
        action={
          canEdit && (
            <button
              type="button"
              title="Request a reviewer"
              aria-label="Request a reviewer"
              onClick={() => setAdding((a) => !a)}
              className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--ctp-overlay2)] hover:bg-[var(--ctp-surface0)] hover:text-[var(--ctp-text)]"
            >
              <PlusIcon size={13} />
            </button>
          )
        }
      >
        {detail.reviewers.length === 0 ? "No reviewers" : "Reviewers"}
      </SidebarHeading>
      {adding && (
        <input
          ref={inputRef}
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
            if (e.key === "Escape") setAdding(false);
          }}
          placeholder="username or org/team"
          className="mb-2 w-full rounded-md border border-[var(--ctp-surface1)] bg-[var(--ctp-mantle)] px-2.5 py-1.5 text-[13px] text-[var(--ctp-text)] outline-none focus:border-[var(--ctp-blue)]"
        />
      )}
      <div className="flex flex-col gap-2">
        {detail.reviewers.map((r) => {
          const s = REVIEW_STATE[r.state];
          return (
            <div key={`${r.isTeam ? "t" : "u"}:${r.login}`} className="flex items-center gap-2 text-[13px]">
              {r.isTeam ? (
                <span className="flex h-[18px] w-[18px] items-center justify-center rounded bg-[var(--ctp-surface1)] text-[10px] text-[var(--ctp-subtext1)]">
                  T
                </span>
              ) : (
                <Avatar login={r.login} size={18} />
              )}
              <span className="min-w-0 flex-1 truncate text-[var(--ctp-text)]">{r.login}</span>
              <span className="shrink-0 text-[12px]" style={{ color: s.color }}>
                {s.label}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ------------------------------------------------------------
// Checks
// ------------------------------------------------------------

const CHECK_COLOR: Record<CodeReviewCheck["state"], string> = {
  success: "var(--ctp-green)",
  failure: "var(--ctp-red)",
  pending: "var(--ctp-yellow)",
  neutral: "var(--ctp-overlay2)",
  skipped: "var(--ctp-overlay1)",
};

function Checks({ checks, url }: { checks: CodeReviewCheck[]; url: string }) {
  const [showAll, setShowAll] = useState(false);
  if (checks.length === 0) {
    return <SidebarHeading>No checks reported</SidebarHeading>;
  }
  const failed = checks.filter((c) => c.state === "failure").length;
  const pending = checks.filter((c) => c.state === "pending").length;
  const summary = failed
    ? `${failed} failing`
    : pending
      ? `${pending} pending`
      : "All checks passed";
  const visible = showAll ? checks : checks.slice(0, 8);

  return (
    <section>
      <SidebarHeading
        action={
          <button
            type="button"
            onClick={() => void api.openExternalUrl(`${url}/checks`)}
            className="text-[12px] text-[var(--ctp-overlay1)] hover:text-[var(--ctp-text)]"
          >
            {summary}
          </button>
        }
      >
        Checks
      </SidebarHeading>
      <div className="flex flex-col gap-1.5">
        {visible.map((c, i) => (
          <button
            key={`${c.name}-${i}`}
            type="button"
            disabled={!c.url}
            onClick={() => c.url && void api.openExternalUrl(c.url)}
            title={c.workflow ? `${c.workflow} / ${c.name}` : c.name}
            className="flex items-center gap-2 text-left text-[13px] text-[var(--ctp-subtext1)] enabled:hover:text-[var(--ctp-text)]"
          >
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: CHECK_COLOR[c.state] }} />
            <span className="min-w-0 truncate">{c.name}</span>
          </button>
        ))}
      </div>
      {checks.length > 8 && (
        <button
          type="button"
          onClick={() => setShowAll((s) => !s)}
          className="mt-2 text-[12px] text-[var(--ctp-overlay1)] hover:text-[var(--ctp-text)]"
        >
          {showAll ? "Show fewer" : `Show all ${checks.length}`}
        </button>
      )}
    </section>
  );
}

// ------------------------------------------------------------
// Local workspace
// ------------------------------------------------------------

function LocalWorkspace({ detail }: { detail: CodeReviewDetail }) {
  const workspacesByRepo = useStore((s) => s.workspacesByRepo);
  if (!detail.local) {
    return (
      <section>
        <SidebarHeading>Workspace</SidebarHeading>
        <div className="text-[12px] leading-relaxed text-[var(--ctp-overlay1)]">
          {detail.owner}/{detail.repo} isn't a repository in Tempest.
        </div>
      </section>
    );
  }
  const path = detail.local.workspacePath;
  const name = path
    ? (workspacesByRepo[detail.local.repoId]?.find((w) => w.path === path)?.name ?? path.split("/").pop())
    : null;
  return (
    <section>
      <SidebarHeading>Workspace</SidebarHeading>
      {path ? (
        <>
          <div className="text-[13px] text-[var(--ctp-text)]">
            {detail.local.repoName} / {name}
          </div>
          {detail.local.upToDate === false && (
            <div className="mt-1 text-[12px] leading-relaxed text-[var(--ctp-yellow)]">
              Doesn't have the PR's latest commit ({detail.headRefOid.slice(0, 7)}). Pull or fetch
              before relying on the local code.
            </div>
          )}
        </>
      ) : (
        <div className="text-[12px] leading-relaxed text-[var(--ctp-overlay1)]">
          Not checked out. Use Review → Check out to open it in {detail.local.repoName}.
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------
// Review-reply monitor (the user's own PRs)
// ------------------------------------------------------------

interface MonitorState {
  monitoring: boolean;
  drafts: PRDraftSummary[];
  lastPoll: string | null;
  refresh: () => Promise<void>;
}

function useMonitor(prNumber: number, workspacePath: string | null): MonitorState {
  const [monitoring, setMonitoring] = useState(false);
  const [drafts, setDrafts] = useState<PRDraftSummary[]>([]);
  const [lastPoll, setLastPoll] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!workspacePath) {
      setMonitoring(false);
      setDrafts([]);
      return;
    }
    const status = await api.getPRMonitorStatus(workspacePath).catch(() => null);
    const on = !!status && status.prNumber === prNumber;
    setMonitoring(on);
    if (!on) {
      setDrafts([]);
      return;
    }
    const [d, poll] = await Promise.all([api.getPRDrafts(workspacePath), api.getLastPoll(workspacePath)]);
    setDrafts(d);
    setLastPoll(poll);
  }, [workspacePath, prNumber]);

  useEffect(() => {
    void refresh();
    if (!workspacePath) return;
    return onPRDraftsChanged((path, next) => {
      if (path === workspacePath) setDrafts(next as PRDraftSummary[]);
    });
  }, [refresh, workspacePath]);

  return { monitoring, drafts, lastPoll, refresh };
}

function ReplyMonitorToggle({
  detail,
  workspacePath,
  monitor,
}: {
  detail: CodeReviewDetail;
  workspacePath: string;
  monitor: MonitorState;
}) {
  const { monitoring, lastPoll, refresh } = monitor;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      if (monitoring) {
        await api.stopPRMonitor(workspacePath);
      } else {
        await api.startPRMonitor({
          workspacePath,
          prNumber: detail.number,
          prURL: detail.url,
          owner: detail.owner,
          repo: detail.repo,
        });
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <SidebarHeading
        action={
          <button
            type="button"
            role="switch"
            aria-checked={monitoring}
            disabled={busy}
            onClick={() => void toggle()}
            className="relative h-[18px] w-8 rounded-full transition-colors disabled:opacity-50"
            style={{ backgroundColor: monitoring ? "var(--ctp-green)" : "var(--ctp-surface1)" }}
          >
            <span
              className="absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-all"
              style={{ left: monitoring ? 16 : 2 }}
            />
          </button>
        }
      >
        Draft replies to reviews
      </SidebarHeading>
      <div className="text-[12px] leading-relaxed text-[var(--ctp-overlay1)]">
        {monitoring
          ? `Watching for new review comments${lastPoll ? ` · checked ${shortAge(lastPoll)} ago` : ""}.`
          : "An agent drafts a reply to each new review comment for you to approve."}
      </div>
      {monitoring && (
        <button
          type="button"
          onClick={() => void api.pollNow(workspacePath).then(refresh)}
          className="mt-1.5 text-[12px] text-[var(--ctp-overlay2)] hover:text-[var(--ctp-text)]"
        >
          Check now
        </button>
      )}
      {error && <div className="mt-1.5 text-[12px] text-[var(--ctp-red)]">{error}</div>}
    </section>
  );
}

function ReplyDrafts({ monitor }: { monitor: MonitorState }) {
  const { monitoring, drafts, refresh } = monitor;
  const [error, setError] = useState<string | null>(null);
  if (!monitoring || drafts.length === 0) return null;

  const pending = drafts.filter((d) => d.status === "pending" || d.status === "failed");
  const done = drafts.filter((d) => d.status !== "pending" && d.status !== "failed");

  return (
    <section className="mb-8">
      <h2 className="mb-3 text-[15px] font-semibold text-[var(--ctp-text)]" style={{ textShadow: "none" }}>
        Draft replies{pending.length > 0 ? ` (${pending.length})` : ""}
      </h2>
      {error && <div className="mb-2 text-xs text-[var(--ctp-red)]">{error}</div>}
      <div className="flex flex-col gap-3">
        {[...pending, ...done].map((draft) => (
          <div key={draft.id} className={done.includes(draft) ? "opacity-60" : undefined}>
            <DraftCard
              draft={draft}
              onApprove={async (id) => {
                const res = await api.approveDraft(id);
                setError(res.success ? null : `Failed to send: ${res.error}`);
                void refresh();
              }}
              onDismiss={async (id, abandon) => {
                await api.dismissDraft(id, abandon);
                void refresh();
              }}
              onEditReply={async (id, text) => {
                await api.updateDraftText(id, text);
                void refresh();
              }}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
