// ============================================================
// SessionPanel — right-hand toolbar describing the workspace's current
// coding-agent session: where it runs, how full its context is, what it
// changed, what it rendered, which PRs it opened and what it read.
// Replaces the old "PR" dropdown; the PR workflow lives in its PR section.
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EditorType, PaneTabKind } from "../../../../shared/ipc-types";
import type {
  SessionArtifact,
  SessionContextCategory,
  SessionInsights,
  SessionInsightsAgentKind,
} from "../../../../shared/ipc-types";
import { allPanes, createTab, updatingPane, type PaneTab } from "../../models/pane-node";
import { useStore, SESSION_PANEL_MAX_WIDTH, SESSION_PANEL_MIN_WIDTH } from "../../state/store";
import { addTab } from "../../state/actions";
import { api, upsertPreviewPane } from "../../state/rpc-client";
import { openInBrowserTab, usePRActions } from "./usePRActions";
import {
  AGENT_LABELS,
  agentTabsIn,
  browserUrlsIn,
  displayPath,
  formatTokens,
  pickAgentTab,
  relativeTime,
  urlLabel,
} from "./session-panel-helpers";

const POLL_MS = 3000;
const COLLAPSED_KEY = "tempest.sessionPanel.collapsed";

const CATEGORY_COLORS: Record<SessionContextCategory["key"], string> = {
  system: "var(--ctp-overlay1)",
  attachments: "var(--ctp-mauve)",
  user: "var(--ctp-blue)",
  assistant: "var(--ctp-green)",
  toolCalls: "var(--ctp-peach)",
  toolResults: "var(--ctp-yellow)",
};

interface SessionPanelProps {
  workspacePath: string;
  isVisible: boolean;
}

export function SessionPanel({ workspacePath, isVisible }: SessionPanelProps) {
  const tree = useStore((s) => s.paneTrees[workspacePath]);
  const focusedPaneId = useStore((s) => s.focusedPaneId);
  const width = useStore((s) => s.sessionPanelWidth);
  const setWidth = useStore((s) => s.setSessionPanelWidth);

  // Follow the focused agent tab; remember it while focus is elsewhere.
  const lastTabIdRef = useRef<string | null>(null);
  const active = useMemo(
    () => pickAgentTab(tree, focusedPaneId, lastTabIdRef.current),
    [tree, focusedPaneId],
  );
  if (active) lastTabIdRef.current = active.tab.id;
  const agentTabs = useMemo(() => agentTabsIn(tree), [tree]);
  const browserUrls = useMemo(() => browserUrlsIn(tree), [tree]);

  const agentKind = active?.tab.kind as SessionInsightsAgentKind | undefined;
  const sessionId = active?.tab.sessionId;
  const activityState = active?.tab.activityState;

  const [insights, setInsights] = useState<SessionInsights | null>(null);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const result = await api.getSessionInsights({ workspacePath, agentKind, sessionId });
      setInsights(result);
    } catch (err) {
      console.warn("[session-panel] getSessionInsights failed:", err);
    } finally {
      inFlight.current = false;
    }
  }, [workspacePath, agentKind, sessionId]);

  // Clear stale data when the panel switches to a different session.
  useEffect(() => {
    setInsights(null);
  }, [workspacePath, agentKind, sessionId]);

  useEffect(() => {
    if (!isVisible) return;
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [isVisible, refresh, activityState]);

  const pr = usePRActions(workspacePath);

  // --- Resize (drag the left edge) ---
  const dragRef = useRef<{ move: (e: MouseEvent) => void; up: () => void } | null>(null);
  const [dragging, setDragging] = useState(false);
  const endDrag = useCallback(() => {
    if (dragRef.current) {
      document.removeEventListener("mousemove", dragRef.current.move);
      document.removeEventListener("mouseup", dragRef.current.up);
      dragRef.current = null;
    }
    setDragging(false);
  }, []);
  useEffect(() => endDrag, [endDrag]);
  const onResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    const move = (ev: MouseEvent) => {
      const next = startWidth + (startX - ev.clientX);
      setWidth(Math.min(SESSION_PANEL_MAX_WIDTH, Math.max(SESSION_PANEL_MIN_WIDTH, next)));
    };
    dragRef.current = { move, up: endDrag };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", endDrag);
    setDragging(true);
  };

  const home = insights?.machine.user ? `/Users/${insights.machine.user}` : undefined;
  const cwd = insights?.cwd ?? workspacePath;

  // Session PRs plus the workspace's linked/opened PR, deduplicated.
  const pullRequests = useMemo(() => {
    const list = [...(insights?.pullRequests ?? [])];
    const linked = pr.prState?.prURL;
    if (linked && !list.some((p) => p.url === linked)) {
      const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(linked);
      list.unshift({ url: linked, repo: m?.[1] ?? "", number: m ? Number(m[2]) : 0 });
    }
    return list;
  }, [insights?.pullRequests, pr.prState?.prURL]);

  return (
    <div
      className="relative flex h-full flex-shrink-0 flex-col border-l border-[var(--ctp-surface0)]"
      style={{ width, backgroundColor: "var(--ctp-mantle)" }}
    >
      <div
        className="absolute inset-y-0 -left-[3px] z-10 w-[6px] cursor-col-resize"
        style={{ backgroundColor: dragging ? "var(--ctp-surface2)" : "transparent" }}
        onMouseDown={onResizeStart}
      />

      <PanelHeader
        agentTabs={agentTabs}
        activeTabId={active?.tab.id}
        onPick={(id) => {
          lastTabIdRef.current = id;
          // Picking a tab focuses its pane so the panel and terminal agree.
          const ref = agentTabs.find((t) => t.tab.id === id);
          if (ref) {
            const store = useStore.getState();
            const paneTree = store.paneTrees[workspacePath];
            if (paneTree) {
              store.setPaneTree(
                workspacePath,
                updatingPane(paneTree, ref.paneId, (pane) => ({ ...pane, selectedTabId: id })),
              );
              store.setFocusedPaneId(ref.paneId);
            }
          }
        }}
        insights={insights}
      />

      <div className="flex-1 min-h-0 overflow-y-auto pb-4">
        <EnvironmentSection insights={insights} cwd={cwd} home={home} workspacePath={workspacePath} />

        {active && <ContextSection insights={insights} hasSession={!!sessionId} />}

        {active && (
          <Section id="changes" title="Changes" count={insights?.files.length}>
            {insights && insights.files.length > 0 ? (
              insights.files.map((f) => (
                <Row
                  key={f.path}
                  onClick={() =>
                    agentKind && openChangedFile(f.path, { agentKind, sessionId, workspacePath })
                  }
                  title={`${f.path}\nOpens with this session's changes marked`}
                >
                  <FileIcon />
                  <span className="truncate flex-1 min-w-0" dir="rtl">
                    <bdi>{displayPath(f.path, cwd, home)}</bdi>
                  </span>
                  <span className="flex-shrink-0 font-mono text-[10px]">
                    {f.added > 0 && <span style={{ color: "var(--ctp-green)" }}>+{f.added}</span>}
                    {f.removed > 0 && <span className="ml-1" style={{ color: "var(--ctp-red)" }}>−{f.removed}</span>}
                  </span>
                </Row>
              ))
            ) : (
              <Empty>{sessionId ? "No files edited yet" : "Waiting for the session to start"}</Empty>
            )}
          </Section>
        )}

        {active && (
          <Section id="artifacts" title="Artifacts" count={insights?.artifacts.length}>
            {insights && insights.artifacts.length > 0 ? (
              insights.artifacts.map((a) => {
                const openable = a.kind === "published" ? !!a.url : !!a.filePath;
                return (
                  <Row
                    key={a.id ?? a.url ?? `${a.kind}:${a.title}:${a.lastAt}`}
                    onClick={openable ? () => openArtifact(a, workspacePath) : undefined}
                    title={a.url ?? a.filePath ?? "The rendered file is no longer on disk"}
                  >
                    <ArtifactIcon kind={a.kind} />
                    <span className={`truncate flex-1 min-w-0 ${openable ? "" : "opacity-60"}`}>{a.title}</span>
                    <span className="flex-shrink-0 text-[10px] text-[var(--ctp-overlay0)]">
                      {artifactKindLabel(a.kind)}
                      {a.updates > 1 ? ` · ${a.updates}×` : ""}
                    </span>
                  </Row>
                );
              })
            ) : (
              <Empty>No artifacts yet</Empty>
            )}
          </Section>
        )}

        <Section id="prs" title="Pull Requests" count={pullRequests.length}>
          {pullRequests.map((p) => (
            <Row key={p.url} onClick={() => openInBrowserTab(p.url, "PR")} title={p.url}>
              <PRIcon />
              <span className="truncate flex-1 min-w-0">{p.repo ? `${p.repo.split("/")[1]} #${p.number}` : p.url}</span>
              {p.url === pr.prState?.prURL && (
                <span className="flex-shrink-0 text-[10px] text-[var(--ctp-overlay0)]">linked</span>
              )}
            </Row>
          ))}
          {pr.prError && (
            <div
              className="mx-3 my-1 rounded px-2 py-1 text-[11px] cursor-pointer"
              style={{ backgroundColor: "rgba(243, 139, 168, 0.15)", color: "var(--ctp-red)" }}
              onClick={pr.clearError}
              title="Click to dismiss"
            >
              {pr.prError}
            </div>
          )}
          <div className="flex flex-wrap gap-1 px-3 pt-1.5">
            <ActionButton onClick={pr.openOrUpdatePR} primary>
              {pr.prState ? "Update PR" : "Open PR"}
            </ActionButton>
            <ActionButton onClick={pr.viewPRInBrowser}>View</ActionButton>
            <ActionButton onClick={pr.linkPR}>Link…</ActionButton>
            <ActionButton onClick={pr.reviewPR}>Review…</ActionButton>
          </div>
        </Section>

        <SourcesSection insights={insights} browserUrls={browserUrls} />
      </div>

      {pr.dialogs}
    </div>
  );
}

// --- Header ---

function PanelHeader({
  agentTabs,
  activeTabId,
  onPick,
  insights,
}: {
  agentTabs: ReturnType<typeof agentTabsIn>;
  activeTabId?: string;
  onPick: (tabId: string) => void;
  insights: SessionInsights | null;
}) {
  const active = agentTabs.find((t) => t.tab.id === activeTabId);
  const kind = active?.tab.kind as SessionInsightsAgentKind | undefined;
  return (
    <div className="flex-shrink-0 border-b border-[var(--ctp-surface0)] px-3 py-2">
      <div className="flex items-center gap-2 min-w-0">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ctp-overlay1)]">Session</span>
        <span className="flex-1" />
        {agentTabs.length > 1 && (
          <select
            value={activeTabId}
            onChange={(e) => onPick(e.target.value)}
            className="max-w-[60%] truncate rounded bg-[var(--ctp-surface0)] px-1.5 py-0.5 text-[11px] text-[var(--ctp-text)] outline-none"
          >
            {agentTabs.map((t) => (
              <option key={t.tab.id} value={t.tab.id}>
                {t.tab.label}
              </option>
            ))}
          </select>
        )}
      </div>
      {active ? (
        <div className="mt-1 min-w-0">
          <div className="truncate text-[13px] font-medium text-[var(--ctp-text)]" title={insights?.title ?? active.tab.label}>
            {insights?.title ?? active.tab.label}
          </div>
          <div className="truncate text-[11px] text-[var(--ctp-overlay1)]" title={insights?.sessionId}>
            {kind ? AGENT_LABELS[kind] : ""}
            {insights?.model ? ` · ${insights.model}` : ""}
          </div>
        </div>
      ) : (
        <div className="mt-1 text-[11px] text-[var(--ctp-overlay0)]">No coding agent in this workspace</div>
      )}
    </div>
  );
}

// --- Sections ---

function EnvironmentSection({
  insights,
  cwd,
  home,
  workspacePath,
}: {
  insights: SessionInsights | null;
  cwd: string;
  home?: string;
  workspacePath: string;
}) {
  const dirs = insights?.additionalDirectories ?? [];
  return (
    <Section id="environment" title="Environment">
      <KeyValue label="Machine">
        {insights ? (
          <span title={insights.machine.platform}>
            {insights.machine.hostname}
            <span className="text-[var(--ctp-overlay0)]"> · local</span>
          </span>
        ) : (
          "—"
        )}
      </KeyValue>
      <KeyValue label="Folder">
        <button
          type="button"
          className="truncate text-left hover:underline"
          title={cwd}
          onClick={() => {
            const store = useStore.getState();
            store.setActiveSidebarView("files");
            if (!store.sidebarVisible) store.toggleSidebar();
          }}
        >
          {displayPath(cwd, undefined, home)}
        </button>
      </KeyValue>
      {cwd !== workspacePath && (
        <KeyValue label="Workspace">
          <span className="truncate" title={workspacePath}>
            {displayPath(workspacePath, undefined, home)}
          </span>
        </KeyValue>
      )}
      {insights?.gitBranch && (
        <KeyValue label="Branch">
          <span className="truncate font-mono text-[11px]" title={insights.gitBranch}>
            {insights.gitBranch}
            {insights.isWorktree ? <span className="text-[var(--ctp-overlay0)]"> · worktree</span> : null}
          </span>
        </KeyValue>
      )}
      {dirs.length > 0 && (
        <KeyValue label={dirs.length === 1 ? "Added dir" : "Added dirs"}>
          <div className="flex min-w-0 flex-col">
            {dirs.map((d) => (
              <span key={d} className="truncate" title={d}>
                {displayPath(d, undefined, home)}
              </span>
            ))}
          </div>
        </KeyValue>
      )}
    </Section>
  );
}

function ContextSection({ insights, hasSession }: { insights: SessionInsights | null; hasSession: boolean }) {
  const ctx = insights?.context;
  if (!ctx) {
    return (
      <Section id="context" title="Context" defaultCollapsed>
        <Empty>
          {!hasSession
            ? "Waiting for the session to start"
            : insights?.agentKind === "pi" || insights?.agentKind === "antigravity"
              ? "This agent doesn't report token usage"
              : "No model calls yet"}
        </Empty>
      </Section>
    );
  }
  const pct = Math.min(100, (ctx.usedTokens / ctx.windowTokens) * 100);
  const free = Math.max(0, ctx.windowTokens - ctx.usedTokens);
  const barColor = pct >= 90 ? "var(--ctp-red)" : pct >= 75 ? "var(--ctp-peach)" : undefined;
  return (
    <Section
      id="context"
      title="Context"
      defaultCollapsed
      summary={
        <span className="font-mono text-[10px]" style={{ color: barColor ?? "var(--ctp-subtext0)" }}>
          {pct.toFixed(0)}% used
        </span>
      }
    >
      <div className="px-3">
        <div className="flex items-baseline justify-between text-[12px]">
          <span className="text-[var(--ctp-text)]">
            {formatTokens(ctx.usedTokens)} <span className="text-[var(--ctp-overlay0)]">/ {formatTokens(ctx.windowTokens)}</span>
          </span>
          <span className="font-mono text-[11px]" style={{ color: barColor ?? "var(--ctp-subtext0)" }}>
            {pct.toFixed(0)}%
          </span>
        </div>
        <div
          className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full"
          style={{ backgroundColor: "var(--ctp-surface0)" }}
        >
          {ctx.categories.map((c) => (
            <div
              key={c.key}
              style={{ width: `${(c.tokens / ctx.windowTokens) * 100}%`, backgroundColor: CATEGORY_COLORS[c.key] }}
            />
          ))}
        </div>
        <div className="mt-2 flex flex-col gap-0.5">
          {ctx.categories.map((c) => (
            <LegendRow key={c.key} color={CATEGORY_COLORS[c.key]} label={c.label} tokens={c.tokens} total={ctx.windowTokens} />
          ))}
          <LegendRow color="var(--ctp-surface1)" label="Free space" tokens={free} total={ctx.windowTokens} />
        </div>
        <div className="mt-1.5 text-[10px] text-[var(--ctp-overlay0)]">
          {insights!.turns} {insights!.turns === 1 ? "turn" : "turns"} · {insights!.toolCalls} tool calls
          {ctx.compactions > 0 ? ` · compacted ${ctx.compactions}×` : ""}
          <span title="Totals come from the agent's reported usage; the split across categories is estimated from transcript size.">
            {" "}
            · split estimated
          </span>
        </div>
      </div>
    </Section>
  );
}

function SourcesSection({
  insights,
  browserUrls,
}: {
  insights: SessionInsights | null;
  browserUrls: Array<{ url: string; label: string }>;
}) {
  const sources = insights?.sources ?? [];
  const count = sources.length + browserUrls.length;
  return (
    <Section id="sources" title="Sources" count={count}>
      {count === 0 && <Empty>No web pages or searches yet</Empty>}
      {sources.map((s) => {
        if (s.kind === "search") {
          return (
            <Row
              key={`search:${s.target}`}
              onClick={() => openInBrowserTab(`https://www.google.com/search?q=${encodeURIComponent(s.target)}`, "Search")}
              title={`Searched: ${s.target}`}
            >
              <SearchIcon />
              <span className="truncate flex-1 min-w-0">{s.target}</span>
              <Meta count={s.count} lastAt={s.lastAt} />
            </Row>
          );
        }
        const { host, rest } = urlLabel(s.target);
        return (
          <Row key={`fetch:${s.target}`} onClick={() => openInBrowserTab(s.target, host)} title={s.target}>
            <GlobeIcon />
            <span className="truncate flex-1 min-w-0">
              {host}
              <span className="text-[var(--ctp-overlay0)]">{rest}</span>
            </span>
            <Meta count={s.count} lastAt={s.lastAt} />
          </Row>
        );
      })}
      {browserUrls.length > 0 && (
        <>
          <div className="px-3 pt-2 pb-0.5 text-[10px] uppercase tracking-wider text-[var(--ctp-overlay0)]">Open in browser panes</div>
          {browserUrls.map((b) => {
            const { host, rest } = urlLabel(b.url);
            return (
              <Row key={`browser:${b.url}`} onClick={() => openInBrowserTab(b.url, host)} title={b.url}>
                <BrowserIcon />
                <span className="truncate flex-1 min-w-0">
                  {host}
                  <span className="text-[var(--ctp-overlay0)]">{rest}</span>
                </span>
              </Row>
            );
          })}
        </>
      )}
    </Section>
  );
}

// --- Actions ---

/**
 * Open a file the session changed, with those changes marked. Always uses
 * Monaco (terminal editors can't show the markers). Reuses an editor tab
 * already showing this file's session changes.
 */
function openChangedFile(
  filePath: string,
  sessionChanges: NonNullable<PaneTab["sessionChanges"]>,
): void {
  const store = useStore.getState();
  const tree = store.paneTrees[sessionChanges.workspacePath];
  if (tree) {
    for (const pane of allPanes(tree)) {
      const existing = pane.tabs.find(
        (t) => t.kind === PaneTabKind.Editor && t.editorFilePath === filePath && t.sessionChanges,
      );
      if (existing) {
        store.setPaneTree(
          sessionChanges.workspacePath,
          updatingPane(tree, pane.id, (p) => ({ ...p, selectedTabId: existing.id })),
        );
        store.setFocusedPaneId(pane.id);
        return;
      }
    }
  }
  if (!store.focusedPaneId) return;
  const name = filePath.split("/").pop() ?? "File";
  addTab(
    store.focusedPaneId,
    createTab(PaneTabKind.Editor, name, {
      editorFilePath: filePath,
      editorType: EditorType.Monaco,
      sessionChanges,
    }),
  );
}

function openArtifact(a: SessionArtifact, workspacePath: string): void {
  if (a.kind === "published") {
    if (a.url) openInBrowserTab(a.url, a.title);
    return;
  }
  if (!a.filePath || !a.id) return;
  const idField = a.kind === "webpage" ? "webpageId" : a.kind === "mermaid" ? "mermaidDiagramId" : "markdownId";
  void upsertPreviewPane({ workspacePath, title: a.title, filePath: a.filePath, id: a.id, idField });
}

function artifactKindLabel(kind: SessionArtifact["kind"]): string {
  if (kind === "published") return "claude.ai";
  if (kind === "mermaid") return "diagram";
  return kind;
}

// --- Building blocks ---

function readCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function Section({
  id,
  title,
  count,
  defaultCollapsed = false,
  summary,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  defaultCollapsed?: boolean;
  /** Shown in the header while collapsed. */
  summary?: ReactNode;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(() => readCollapsed()[id] ?? defaultCollapsed);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify({ ...readCollapsed(), [id]: next }));
    } catch {
      /* storage unavailable */
    }
  };
  return (
    <div className="border-b border-[var(--ctp-surface0)] py-2">
      <button type="button" onClick={toggle} className="flex w-full items-center gap-1 px-3 pb-1 text-left">
        <svg
          className={`w-2.5 h-2.5 text-[var(--ctp-overlay0)] transition-transform ${collapsed ? "" : "rotate-90"}`}
          viewBox="0 0 16 16"
          fill="currentColor"
        >
          <path d="M6 3l5 5-5 5V3z" />
        </svg>
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ctp-overlay1)]">{title}</span>
        <span className="flex-1" />
        {collapsed && summary}
        {count !== undefined && count > 0 && (
          <span className="text-[10px] font-mono text-[var(--ctp-overlay0)]">{count}</span>
        )}
      </button>
      {!collapsed && <div className="flex flex-col">{children}</div>}
    </div>
  );
}

function Row({ children, onClick, title }: { children: ReactNode; onClick?: () => void; title?: string }) {
  return (
    <div
      role={onClick ? "button" : undefined}
      onClick={onClick}
      title={title}
      className={`mx-1.5 flex items-center gap-2 rounded-md px-1.5 py-1 text-[12px] text-[var(--ctp-subtext1)] min-w-0 ${
        onClick ? "cursor-pointer hover:bg-[var(--ctp-surface0)] hover:text-[var(--ctp-text)]" : ""
      }`}
    >
      {children}
    </div>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 px-3 py-0.5 text-[12px] min-w-0">
      <span className="w-[72px] flex-shrink-0 text-[var(--ctp-overlay1)]">{label}</span>
      <div className="flex min-w-0 flex-1 text-[var(--ctp-subtext1)]">{children}</div>
    </div>
  );
}

function LegendRow({ color, label, tokens, total }: { color: string; label: string; tokens: number; total: number }) {
  return (
    <div className="flex items-center gap-2 text-[11px]">
      <span className="inline-block h-2 w-2 flex-shrink-0 rounded-sm" style={{ backgroundColor: color }} />
      <span className="flex-1 truncate text-[var(--ctp-subtext0)]">{label}</span>
      <span className="font-mono text-[var(--ctp-overlay1)]">{formatTokens(tokens)}</span>
      <span className="w-9 text-right font-mono text-[var(--ctp-overlay0)]">{((tokens / total) * 100).toFixed(1)}%</span>
    </div>
  );
}

function Meta({ count, lastAt }: { count: number; lastAt?: string }) {
  const when = relativeTime(lastAt);
  return (
    <span className="flex-shrink-0 text-[10px] text-[var(--ctp-overlay0)]">
      {count > 1 ? `${count}× ` : ""}
      {when}
    </span>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="px-3 py-0.5 text-[11px] text-[var(--ctp-overlay0)]">{children}</div>;
}

function ActionButton({ children, onClick, primary }: { children: ReactNode; onClick: () => void; primary?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded px-2 py-0.5 text-[11px] transition-colors hover:brightness-110"
      style={
        primary
          ? { backgroundColor: "var(--ctp-blue)", color: "var(--ctp-base)" }
          : { backgroundColor: "var(--ctp-surface0)", color: "var(--ctp-text)" }
      }
    >
      {children}
    </button>
  );
}

// --- Icons ---

const iconProps = {
  className: "w-3.5 h-3.5 flex-shrink-0 text-[var(--ctp-overlay1)]",
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.3,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

function FileIcon() {
  return (
    <svg {...iconProps}>
      <path d="M4 1.5h5l3 3v10H4z" />
      <path d="M9 1.5v3h3" />
    </svg>
  );
}

function PRIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="5" cy="3.5" r="1.75" />
      <circle cx="5" cy="12.5" r="1.75" />
      <circle cx="11" cy="12.5" r="1.75" />
      <path d="M5 5.25v5.5M11 10.75V6.5c0-1.5-1-2.5-2.5-2.5H7" />
    </svg>
  );
}

function GlobeIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M1.75 8h12.5M8 1.75c1.8 1.9 2.6 4 2.6 6.25S9.8 12.35 8 14.25C6.2 12.35 5.4 10.25 5.4 8S6.2 3.65 8 1.75z" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5l3.5 3.5" />
    </svg>
  );
}

function BrowserIcon() {
  return (
    <svg {...iconProps}>
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="1.5" />
      <path d="M1.75 5.5h12.5" />
    </svg>
  );
}

function ArtifactIcon({ kind }: { kind: SessionArtifact["kind"] }) {
  if (kind === "mermaid") {
    return (
      <svg {...iconProps}>
        <rect x="1.75" y="2" width="5" height="3.5" rx="0.75" />
        <rect x="9.25" y="10.5" width="5" height="3.5" rx="0.75" />
        <path d="M4.25 5.5v2.5h7.5v2.5" />
      </svg>
    );
  }
  if (kind === "markdown") {
    return (
      <svg {...iconProps}>
        <rect x="1.5" y="3.5" width="13" height="9" rx="1.5" />
        <path d="M4 10V6l2 2 2-2v4M11 6v4M9.75 8.75L11 10l1.25-1.25" />
      </svg>
    );
  }
  if (kind === "published") {
    return (
      <svg {...iconProps}>
        <path d="M8 1.75l5.5 3v6.5L8 14.25l-5.5-3v-6.5z" />
        <path d="M2.5 4.75L8 7.75l5.5-3M8 7.75v6.5" />
      </svg>
    );
  }
  return (
    <svg {...iconProps}>
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="1.5" />
      <path d="M5 7l-1.5 1.5L5 10M11 7l1.5 1.5L11 10M9 6.5l-2 4" />
    </svg>
  );
}
