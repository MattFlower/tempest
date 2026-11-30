// ============================================================
// PRDetail — the right side of Code Review for one PR.
//
// Toolbar: Summary / Changes tabs, copy link, open on GitHub,
// Review ▾ (agent review, checkout, comment, request changes),
// Approve ▾, Merge ▾. Below: the Summary or Changes body, and a
// composer that launches a coding agent on the PR.
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ViewMode,
  type CodeReviewDetail,
  type CodeReviewMergeMethod,
  type CodeReviewReviewEvent,
} from "../../../../shared/ipc-types";
import { allPanes } from "../../models/pane-node";
import { focusAgentTab } from "../../state/actions";
import { api } from "../../state/rpc-client";
import { useStore } from "../../state/store";
import { focusWhenReady, type PRRef } from "./code-review-helpers";
import { PRSummary } from "./PRSummary";
import { PRChanges } from "./PRChanges";
import {
  ActionMenu,
  ArrowUp,
  ExternalIcon,
  IconButton,
  LinkIcon,
  MinusIcon,
  PlusIcon,
  type ActionMenuItem,
} from "./ui";

type Tab = "summary" | "changes";
type AgentKind = "claude" | "codex" | "pi" | "antigravity";

const AGENTS: { id: AgentKind; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "pi", label: "Pi" },
  { id: "antigravity", label: "Antigravity" },
];

const AGENT_KINDS = new Set<string>(AGENTS.map((a) => a.id));

const MERGE_LABEL: Record<CodeReviewMergeMethod, string> = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
};

interface Props {
  pr: PRRef;
  /** Whether this Code Review instance is on screen right now. */
  isVisible: boolean;
  /** The PR is in the "Authored by me" list (fallback when gh can't say who the user is). */
  listedAsMine: boolean;
  /** Called after an action changed the PR, so the list can refresh. */
  onChanged: () => void;
}

/** A pending confirmation shown under the toolbar. */
type Confirm =
  | { kind: "checkout"; proceed: () => void }
  | {
      kind: "merge";
      method: CodeReviewMergeMethod;
      /**
       * The head commit from a reload done when the panel opened. Merging
       * is refused by GitHub if the branch has moved past it. null while
       * that reload runs.
       */
      headOid: string | null;
      loadFailed?: boolean;
    };

/** Leave Code Review and show a workspace's terminals. */
function goToWorkspace(workspacePath: string) {
  const store = useStore.getState();
  store.clearAppOverlays();
  if (store.selectedWorkspacePath !== workspacePath) store.selectWorkspace(workspacePath);
  store.setViewMode(workspacePath, ViewMode.Terminal);
}

function hasTerminalTab(terminalId: string): boolean {
  return Object.values(useStore.getState().paneTrees).some((tree) =>
    allPanes(tree).some((pane) => pane.tabs.some((t) => t.terminalId === terminalId)),
  );
}

export function PRDetail({ pr, isVisible, listedAsMine, onChanged }: Props) {
  const [detail, setDetail] = useState<CodeReviewDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("summary");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [reviewForm, setReviewForm] = useState<CodeReviewReviewEvent | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [question, setQuestion] = useState("");
  const [hasOpenedChanges, setHasOpenedChanges] = useState(false);
  useEffect(() => {
    if (tab === "changes") setHasOpenedChanges(true);
  }, [tab]);

  // Checkouts can take a while. When one finishes, only move the user to
  // the workspace if they are still looking at this PR.
  const mountedRef = useRef(true);
  const visibleRef = useRef(isVisible);
  visibleRef.current = isVisible;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const stillHere = () => mountedRef.current && visibleRef.current;

  // A pending "focus the agent's tab once it appears"; cancelled on unmount.
  const cancelFocusRef = useRef<() => void>(() => {});
  useEffect(() => () => cancelFocusRef.current(), []);

  /** Load (or reload) the PR. Resolves to the fresh detail, or null on error. */
  const load = useCallback(async (): Promise<CodeReviewDetail | null> => {
    try {
      const res = await api.getCodeReviewDetail(pr);
      if (!mountedRef.current) return null;
      if ("error" in res) {
        setLoadError(res.error);
        return null;
      }
      setDetail(res);
      setLoadError(null);
      return res;
    } catch (err) {
      if (mountedRef.current) setLoadError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [pr]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = useCallback(
    async (label: string, action: () => Promise<{ ok: true } | { ok: false; error: string }>, done?: string) => {
      setBusy(label);
      setNotice(null);
      try {
        const res = await action();
        if (!mountedRef.current) return res.ok;
        if (!res.ok) {
          setNotice({ kind: "error", text: res.error });
          return false;
        }
        if (done) setNotice({ kind: "info", text: done });
        await load();
        onChanged();
        return true;
      } catch (err) {
        if (mountedRef.current) setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
        return false;
      } finally {
        if (mountedRef.current) setBusy(null);
      }
    },
    [load, onChanged],
  );

  // Agent picker default: the user's default pane kind when it's an agent.
  const defaultPaneKind = useStore((s) => s.config?.defaultPaneKind);
  const [agent, setAgent] = useState<AgentKind>(() =>
    defaultPaneKind && AGENT_KINDS.has(defaultPaneKind) ? (defaultPaneKind as AgentKind) : "claude",
  );
  // Confirm panels act on whatever is in the picker and composer when the
  // user clicks confirm, not when the panel opened.
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const questionRef = useRef(question);
  questionRef.current = question;

  const launchAgent = async (kind: AgentKind, q: string) => {
    const agentLabel = AGENTS.find((a) => a.id === kind)!.label;
    setBusy("agent");
    setNotice({
      kind: "info",
      text: detail?.local?.workspacePath
        ? `Starting ${agentLabel}…`
        : `Checking out the pull request and starting ${agentLabel}…`,
    });
    try {
      const res = await api.askAgentAboutPR(pr, kind, q);
      if (!res.ok) {
        if (mountedRef.current) setNotice({ kind: "error", text: res.error });
        return;
      }
      if (mountedRef.current) {
        setQuestion("");
        setNotice(
          res.warning
            ? { kind: "error", text: res.warning }
            : { kind: "info", text: `${agentLabel} is running in a new tab in the PR's workspace.` },
        );
        void load();
      }
      cancelFocusRef.current();
      cancelFocusRef.current = focusWhenReady({
        hasTab: () => hasTerminalTab(res.agentId),
        subscribe: (listener) => useStore.subscribe(listener),
        stillHere,
        focus: () => {
          focusAgentTab(res.workspacePath, res.agentId);
        },
      });
    } catch (err) {
      if (mountedRef.current) setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const checkout = async () => {
    setBusy("checkout");
    setNotice({ kind: "info", text: "Checking out the pull request…" });
    try {
      const res = await api.checkoutCodeReviewPR(pr);
      if (!res.ok) {
        if (mountedRef.current) setNotice({ kind: "error", text: res.error });
        return;
      }
      if (mountedRef.current) {
        setNotice(res.warning ? { kind: "error", text: res.warning } : null);
        void load();
      }
      if (stillHere()) goToWorkspace(res.workspacePath);
    } catch (err) {
      if (mountedRef.current) setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  if (!detail) {
    return (
      <div className="flex h-full items-center justify-center px-8 text-center text-sm text-[var(--ctp-overlay1)]">
        {loadError ? (
          <div className="max-w-md">
            <div className="mb-2 text-[var(--ctp-red)]">Couldn't load {pr.owner}/{pr.repo} #{pr.number}</div>
            <div className="whitespace-pre-wrap text-xs">{loadError}</div>
            <button
              type="button"
              onClick={() => void load()}
              className="mt-4 rounded-full bg-[var(--ctp-surface0)] px-3 py-1 text-xs text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)]"
            >
              Try again
            </button>
          </div>
        ) : (
          `Loading ${pr.owner}/${pr.repo} #${pr.number}…`
        )}
      </div>
    );
  }

  // gh tells us who the user is; if that call failed, fall back to whether
  // the PR showed up under "Authored by me".
  const isMine = detail.viewerLogin
    ? detail.viewerLogin.toLowerCase() === detail.author.toLowerCase()
    : listedAsMine;
  const isOpen = detail.state === "open" || detail.state === "draft";
  const canCheckout = !!detail.local;
  const checkedOut = !!detail.local?.workspacePath;
  const notInTempest = `Add ${detail.owner}/${detail.repo} to Tempest to check it out or run an agent on it.`;

  // Checking out someone else's PR runs the repo's prepare script on their
  // code, so ask first. A PR that's already checked out (or the user's own)
  // goes straight through.
  const withCheckoutConfirm = (proceed: () => void) => {
    if (checkedOut || isMine) proceed();
    else setConfirm({ kind: "checkout", proceed });
  };

  const reviewItems: (ActionMenuItem | "separator")[] = [
    {
      label: `Review with ${AGENTS.find((a) => a.id === agent)!.label}`,
      description: canCheckout
        ? checkedOut
          ? "Starts an agent in the PR's workspace"
          : "Checks the PR out into a workspace, then starts an agent"
        : notInTempest,
      onSelect: () => withCheckoutConfirm(() => void launchAgent(agentRef.current, "")),
      disabled: !canCheckout,
    },
    {
      label: checkedOut ? "Open workspace" : "Check out in a workspace",
      description: canCheckout ? undefined : notInTempest,
      onSelect: () =>
        checkedOut ? goToWorkspace(detail.local!.workspacePath!) : withCheckoutConfirm(() => void checkout()),
      disabled: !canCheckout,
    },
    "separator",
    { label: "Comment…", onSelect: () => setReviewForm("comment"), disabled: !isOpen },
    {
      label: "Request changes…",
      onSelect: () => setReviewForm("request_changes"),
      disabled: !isOpen || isMine,
      description: isMine ? "You can't request changes on your own PR" : undefined,
    },
  ];

  const approveItems: ActionMenuItem[] = [
    {
      label: "Approve",
      onSelect: () => void run("approve", () => api.submitCodeReview(pr, "approve", ""), "Approved."),
    },
    { label: "Approve with comment…", onSelect: () => setReviewForm("approve") },
  ];

  const mergeItems: (ActionMenuItem | "separator")[] = [];
  if (detail.state === "draft") {
    mergeItems.push(
      {
        label: "Mark ready for review",
        onSelect: () => void run("ready", () => api.markCodeReviewPRReady(pr), "Marked ready for review."),
      },
      "separator",
    );
  }
  const conflicting = detail.mergeable === "CONFLICTING";
  const mergeBlocked = detail.state !== "open" || conflicting;
  const mergeNote =
    detail.state === "draft" ? "Draft PRs can't be merged" : conflicting ? "This branch has conflicts" : undefined;
  // Reload before confirming so the warnings (reviews, checks, new
  // pushes) describe the PR as it is now, not as it was when it was opened.
  const openMergeConfirm = async (method: CodeReviewMergeMethod) => {
    setConfirm({ kind: "merge", method, headOid: null });
    const fresh = await load();
    if (!mountedRef.current) return;
    setConfirm((c) =>
      c?.kind === "merge" && c.method === method
        ? { ...c, headOid: fresh?.headRefOid ?? null, loadFailed: !fresh }
        : c,
    );
  };
  (["squash", "merge", "rebase"] as const).forEach((method, i) => {
    mergeItems.push({
      label: `${MERGE_LABEL[method]}…`,
      description: i === 0 ? mergeNote : undefined,
      disabled: mergeBlocked,
      onSelect: () => void openMergeConfirm(method),
    });
  });

  return (
    <div className="relative flex h-full flex-col">
      {/* ---- Toolbar ---- */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--ctp-surface0)] px-3 py-2">
        <div className="flex items-center rounded-full bg-[var(--ctp-surface0)]/70 p-0.5">
          <TabButton active={tab === "summary"} onClick={() => setTab("summary")}>
            Summary
          </TabButton>
          <TabButton active={tab === "changes"} onClick={() => setTab("changes")}>
            Changes
            <span className="ml-1.5 font-mono text-[12px] text-[var(--ctp-green)]">+{detail.additions}</span>
            <span className="ml-1 font-mono text-[12px] text-[var(--ctp-red)]">−{detail.deletions}</span>
          </TabButton>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <div className="flex items-center rounded-full bg-[var(--ctp-surface0)]/70 p-0.5">
            <IconButton
              title="Copy link"
              onClick={() => {
                api.clipboardWrite(detail.url);
                setNotice({ kind: "info", text: "Link copied." });
              }}
            >
              <LinkIcon />
            </IconButton>
            <IconButton title="Open on GitHub" onClick={() => void api.openExternalUrl(detail.url)}>
              <ExternalIcon />
            </IconButton>
          </div>
          <ActionMenu label="Review" items={reviewItems} busy={busy === "agent" || busy === "checkout"} />
          {!isMine && (
            <ActionMenu label="Approve" items={approveItems} disabled={!isOpen} busy={busy === "approve"} />
          )}
          <ActionMenu
            label="Merge"
            variant="primary"
            items={mergeItems}
            disabled={!isOpen}
            busy={busy === "merge" || busy === "ready"}
            title={!isOpen ? `This pull request is ${detail.state}` : undefined}
          />
        </div>
      </div>

      {notice && (
        <div
          className={[
            "flex items-start gap-3 border-b px-4 py-2 text-xs",
            notice.kind === "error"
              ? "border-[var(--ctp-red)]/30 bg-[var(--ctp-red)]/10 text-[var(--ctp-red)]"
              : "border-[var(--ctp-surface0)] bg-[var(--ctp-mantle)] text-[var(--ctp-subtext0)]",
          ].join(" ")}
        >
          <span className="min-w-0 flex-1 whitespace-pre-wrap">{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="shrink-0 opacity-70 hover:opacity-100">
            Dismiss
          </button>
        </div>
      )}

      {confirm?.kind === "checkout" && (
        <ConfirmPanel
          title={`Check out ${detail.author || "this author"}'s code?`}
          lines={[
            `This creates a workspace in ${detail.local?.repoName ?? detail.repo} on the PR's branch and runs the repository's prepare script there (for example, installing dependencies). That runs code from the pull request on your machine.`,
            "Only continue if you trust this pull request.",
          ]}
          confirmLabel="Check out"
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const { proceed } = confirm;
            setConfirm(null);
            proceed();
          }}
        />
      )}

      {confirm?.kind === "merge" && (
        <MergeConfirm
          detail={detail}
          confirm={confirm}
          blockedReason={mergeBlocked ? (mergeNote ?? `This pull request is ${detail.state}`) : null}
          busy={busy === "merge"}
          onCancel={() => setConfirm(null)}
          onConfirm={async (headOid) => {
            const method = confirm.method;
            const ok = await run("merge", () => api.mergeCodeReviewPR(pr, method, headOid), "Merged.");
            if (ok && mountedRef.current) setConfirm(null);
          }}
        />
      )}

      {reviewForm && (
        <ReviewForm
          event={reviewForm}
          busy={busy === "review"}
          onCancel={() => setReviewForm(null)}
          onSubmit={async (body) => {
            const ok = await run(
              "review",
              () => api.submitCodeReview(pr, reviewForm, body),
              reviewForm === "approve" ? "Approved." : reviewForm === "comment" ? "Comment posted." : "Changes requested.",
            );
            if (ok) setReviewForm(null);
          }}
        />
      )}

      {/* ---- Body ---- */}
      <div className="relative min-h-0 flex-1">
        <div className={tab === "summary" ? "h-full" : "hidden"}>
          <PRSummary detail={detail} isMine={isMine} onAction={run} />
        </div>
        {/* Changes loads its diff on first open, then stays mounted. */}
        {hasOpenedChanges && (
          <div className={tab === "changes" ? "h-full" : "hidden"}>
            <PRChanges pr={pr} headOid={detail.headRefOid} />
          </div>
        )}
      </div>

      <AskComposer
        prLabel={`${detail.owner}/${detail.repo} #${detail.number}`}
        text={question}
        onTextChange={setQuestion}
        agent={agent}
        onAgentChange={setAgent}
        disabled={!canCheckout}
        disabledReason={notInTempest}
        busy={busy === "agent"}
        onSubmit={() => withCheckoutConfirm(() => void launchAgent(agentRef.current, questionRef.current))}
      />
    </div>
  );
}

/** What a reviewer should know before merging. The first line is always the summary. */
function mergeWarnings(detail: CodeReviewDetail): string[] {
  const lines = ["Merging can't be undone from Tempest."];
  if (detail.reviewDecision === "CHANGES_REQUESTED") lines.push("A reviewer requested changes.");
  else if (detail.reviewDecision === "REVIEW_REQUIRED") lines.push("Required reviews haven't been given yet.");
  const failing = detail.checks.filter((c) => c.state === "failure").length;
  const pending = detail.checks.filter((c) => c.state === "pending").length;
  if (failing) lines.push(`${failing} check${failing === 1 ? " is" : "s are"} failing.`);
  if (pending) lines.push(`${pending} check${pending === 1 ? " is" : "s are"} still running.`);
  return lines;
}

function MergeConfirm({
  detail,
  confirm,
  blockedReason,
  busy,
  onCancel,
  onConfirm,
}: {
  detail: CodeReviewDetail;
  confirm: Extract<Confirm, { kind: "merge" }>;
  /** Set when the (reloaded) PR can no longer be merged. */
  blockedReason: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (headOid: string) => void;
}) {
  const label = MERGE_LABEL[confirm.method];
  const title = `${label} #${detail.number} into ${detail.baseRefName}?`;
  let lines: string[];
  let disabledReason: string | null = null;
  if (confirm.headOid === null) {
    lines = [confirm.loadFailed ? "Couldn't reload the pull request. Try again." : "Checking the latest state of the pull request…"];
    disabledReason = "loading";
  } else if (blockedReason) {
    lines = [`${blockedReason}.`];
    disabledReason = blockedReason;
  } else if (detail.headRefOid !== confirm.headOid) {
    lines = ["New commits were pushed while this was open. Close this and review them first."];
    disabledReason = "moved";
  } else {
    lines = mergeWarnings(detail);
  }
  return (
    <ConfirmPanel
      title={title}
      lines={lines}
      warn={!disabledReason && lines.length > 1}
      confirmLabel={label}
      confirmDisabled={!!disabledReason}
      busy={busy}
      onCancel={onCancel}
      onConfirm={() => confirm.headOid && onConfirm(confirm.headOid)}
    />
  );
}

function ConfirmPanel({
  title,
  lines,
  warn,
  confirmLabel,
  confirmDisabled,
  busy,
  onCancel,
  onConfirm,
}: {
  title: string;
  lines: string[];
  warn?: boolean;
  confirmLabel: string;
  confirmDisabled?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  // Focus Cancel, not the action: a stray Enter or Space shouldn't merge
  // a PR or run someone else's code.
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      className="shrink-0 border-b border-[var(--ctp-surface0)] bg-[var(--ctp-mantle)] px-4 py-3"
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <div className="mb-1 text-[13px] font-medium text-[var(--ctp-text)]">{title}</div>
      {lines.map((line, i) => (
        <div
          key={i}
          className="text-xs leading-relaxed"
          style={{ color: warn && i > 0 ? "var(--ctp-yellow)" : "var(--ctp-subtext0)" }}
        >
          {line}
        </div>
      ))}
      <div className="mt-2.5 flex justify-end gap-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          className="rounded-full px-3 py-1 text-xs text-[var(--ctp-overlay2)] hover:text-[var(--ctp-text)]"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || confirmDisabled}
          onClick={onConfirm}
          className="rounded-full bg-[var(--ctp-text)] px-3 py-1 text-xs font-medium text-[var(--ctp-base)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? "Working…" : confirmLabel}
        </button>
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        "flex items-center rounded-full px-3 py-1 text-[13px] transition-colors",
        active
          ? "bg-[var(--ctp-surface1)] text-[var(--ctp-text)]"
          : "text-[var(--ctp-subtext0)] hover:text-[var(--ctp-text)]",
      ].join(" ")}
    >
      {children}
    </button>
  );
}

const REVIEW_FORM_COPY: Record<CodeReviewReviewEvent, { title: string; button: string; placeholder: string }> = {
  approve: { title: "Approve", button: "Approve", placeholder: "Optional comment" },
  comment: { title: "Comment", button: "Comment", placeholder: "Leave a comment on this pull request" },
  request_changes: {
    title: "Request changes",
    button: "Request changes",
    placeholder: "What needs to change before this can merge?",
  },
};

function ReviewForm({
  event,
  busy,
  onCancel,
  onSubmit,
}: {
  event: CodeReviewReviewEvent;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (body: string) => void;
}) {
  const [body, setBody] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), [event]);
  const copy = REVIEW_FORM_COPY[event];
  const canSubmit = !busy && (event === "approve" || body.trim().length > 0);

  return (
    <div className="shrink-0 border-b border-[var(--ctp-surface0)] bg-[var(--ctp-mantle)] px-4 py-3">
      <div className="mb-2 text-xs font-medium text-[var(--ctp-subtext0)]">{copy.title}</div>
      <textarea
        ref={ref}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canSubmit) onSubmit(body);
        }}
        placeholder={copy.placeholder}
        rows={3}
        className="w-full resize-y rounded-md border border-[var(--ctp-surface1)] bg-[var(--ctp-base)] px-3 py-2 text-[13px] text-[var(--ctp-text)] outline-none focus:border-[var(--ctp-blue)]"
      />
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-full px-3 py-1 text-xs text-[var(--ctp-overlay2)] hover:text-[var(--ctp-text)]"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => onSubmit(body)}
          className="rounded-full bg-[var(--ctp-text)] px-3 py-1 text-xs font-medium text-[var(--ctp-base)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? "Submitting…" : copy.button}
        </button>
      </div>
    </div>
  );
}

function AskComposer({
  prLabel,
  text,
  onTextChange,
  agent,
  onAgentChange,
  disabled,
  disabledReason,
  busy,
  onSubmit,
}: {
  prLabel: string;
  text: string;
  onTextChange: (t: string) => void;
  agent: AgentKind;
  onAgentChange: (a: AgentKind) => void;
  disabled: boolean;
  disabledReason: string;
  busy: boolean;
  onSubmit: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const canSend = !disabled && !busy && text.trim().length > 0;

  const send = () => {
    if (canSend) onSubmit();
  };

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center px-6 pb-4">
      <div
        className="pointer-events-auto w-full max-w-[720px] rounded-2xl border border-[var(--ctp-surface1)] shadow-2xl"
        style={{ backgroundColor: "var(--ctp-mantle)" }}
      >
        <div className="flex items-center gap-2 px-4 pt-2.5 pb-2 text-[13px] text-[var(--ctp-subtext0)]">
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            title={collapsed ? "Expand" : "Collapse"}
            aria-label={collapsed ? "Expand composer" : "Collapse composer"}
            className="text-[var(--ctp-overlay1)] hover:text-[var(--ctp-text)]"
          >
            {collapsed ? <PlusIcon size={13} /> : <MinusIcon size={13} />}
          </button>
          <span className="truncate">Reviewing {prLabel}</span>
        </div>
        {!collapsed && (
          <div className="flex items-end gap-2 border-t border-[var(--ctp-surface0)] px-3 py-2.5">
            <textarea
              value={text}
              onChange={(e) => onTextChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
              disabled={disabled}
              rows={1}
              placeholder={disabled ? disabledReason : "Ask about this pull request"}
              className="max-h-40 min-h-[24px] flex-1 resize-none bg-transparent py-1 text-[13px] text-[var(--ctp-text)] outline-none placeholder:text-[var(--ctp-overlay1)] disabled:cursor-not-allowed"
              style={{ fieldSizing: "content" } as React.CSSProperties}
            />
            <select
              value={agent}
              onChange={(e) => onAgentChange(e.target.value as AgentKind)}
              title="Agent"
              className="h-7 rounded-full border border-[var(--ctp-surface1)] bg-[var(--ctp-base)] px-2 text-xs text-[var(--ctp-subtext1)] outline-none"
            >
              {AGENTS.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={send}
              disabled={!canSend}
              title={`Ask ${AGENTS.find((a) => a.id === agent)!.label} (↵)`}
              aria-label="Send"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--ctp-text)] text-[var(--ctp-base)] disabled:cursor-not-allowed disabled:bg-[var(--ctp-surface1)] disabled:text-[var(--ctp-overlay1)]"
            >
              <ArrowUp />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
