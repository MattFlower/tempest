import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../state/store";
import { api } from "../../state/rpc-client";
import {
  focusAgentTab,
  toggleSilenceNotifications,
  toggleWorkspaceMuted,
} from "../../state/actions";
import {
  buildAttentionList,
  type AttentionListItem,
} from "../../state/attention-helpers";
import { PaneTabKind } from "../../../../shared/ipc-types";
import { getCommand } from "../../commands/registry";
import { formatKeystroke } from "../../keybindings/keystroke";

const EMPTY_MUTED: readonly string[] = [];

function formatElapsed(since: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - since) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function agentKindName(kind?: PaneTabKind): string {
  switch (kind) {
    case PaneTabKind.Claude:
      return "Claude";
    case PaneTabKind.Codex:
      return "Codex";
    case PaneTabKind.Antigravity:
      return "Antigravity";
    case PaneTabKind.Pi:
      return "Pi";
    default:
      return "Agent";
  }
}

function stateDotColor(state: AttentionListItem["state"]): string {
  switch (state) {
    case "needs_input":
      return "var(--ctp-red)";
    case "done_unseen":
      return "var(--ctp-blue)";
    case "working":
      return "var(--ctp-green)";
  }
}

function stateActionLabel(state: AttentionListItem["state"]): string {
  switch (state) {
    case "needs_input":
      return "Needs input";
    case "done_unseen":
      return "Finished";
    case "working":
      return "Working";
  }
}

interface SectionProps {
  title: string;
  items: AttentionListItem[];
  now: number;
  multipleRepos: boolean;
  onSelect: (item: AttentionListItem) => void;
  onToggleMute: (workspacePath: string) => void;
}

function AttentionSection({
  title,
  items,
  now,
  multipleRepos,
  onSelect,
  onToggleMute,
}: SectionProps) {
  if (items.length === 0) return null;
  return (
    <div className="mb-3">
      <div className="flex items-center justify-between px-3 py-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ctp-overlay1)]">
          {title}
        </span>
        <span className="text-[10px] font-mono text-[var(--ctp-overlay0)]">
          {items.length}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 px-1.5">
        {items.map((item) => {
          const dotColor = stateDotColor(item.state);
          const isWaiting = item.state !== "working";
          const kindName = agentKindName(item.tabKind);
          const showKindSuffix =
            item.tabLabel.toLowerCase() !== kindName.toLowerCase();
          return (
            <div
              key={item.terminalId}
              role="button"
              tabIndex={0}
              onClick={() => onSelect(item)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(item);
                }
              }}
              className="group flex flex-col gap-0.5 rounded-md px-2.5 py-2 cursor-pointer transition-colors hover:bg-[var(--ctp-surface0)]"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${
                    item.state === "needs_input" ? "animate-pulse" : ""
                  }`}
                  style={{ backgroundColor: dotColor }}
                />
                <span
                  className={`truncate text-[12px] ${
                    isWaiting
                      ? "font-semibold text-[var(--ctp-text)]"
                      : "font-medium text-[var(--ctp-subtext1)]"
                  }`}
                  title={item.workspacePath}
                >
                  {item.workspaceName}
                </span>
                {multipleRepos && item.repoName && (
                  <span className="truncate text-[10px] text-[var(--ctp-overlay0)]">
                    {item.repoName}
                  </span>
                )}
                <span className="flex-1" />
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleMute(item.workspacePath);
                  }}
                  title={
                    item.isMuted
                      ? "Notifications muted for this workspace — click to unmute"
                      : "Mute notifications for this workspace"
                  }
                  className={`p-0.5 rounded transition-opacity ${
                    item.isMuted
                      ? "opacity-100 text-[var(--ctp-overlay1)] hover:text-[var(--ctp-text)]"
                      : "opacity-0 group-hover:opacity-100 text-[var(--ctp-overlay0)] hover:text-[var(--ctp-text)]"
                  }`}
                >
                  <svg
                    className="w-3 h-3"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                    {item.isMuted ? (
                      <>
                        <path d="M8.7 3.7A6 6 0 0 1 18 8c0 3.5 1.1 5.3 2 6" />
                        <path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 4-1.5 6-2 7h11" />
                        <line x1="2" y1="2" x2="22" y2="22" />
                      </>
                    ) : (
                      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                    )}
                  </svg>
                </button>
                <span className="text-[10px] font-mono text-[var(--ctp-overlay0)] flex-shrink-0">
                  {formatElapsed(item.since, now)}
                </span>
              </div>
              <div className="flex items-center gap-1 pl-3.5 min-w-0 text-[11px] text-[var(--ctp-overlay1)]">
                <span className="truncate">
                  {item.tabLabel}
                  {showKindSuffix ? ` (${kindName})` : ""}
                </span>
                <span>·</span>
                <span
                  className="flex-shrink-0"
                  style={{
                    color:
                      item.state === "needs_input"
                        ? "var(--ctp-red)"
                        : item.state === "done_unseen"
                          ? "var(--ctp-blue)"
                          : "var(--ctp-overlay1)",
                  }}
                >
                  {stateActionLabel(item.state)}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function AttentionView() {
  const attentionByTerminalId = useStore((s) => s.attentionByTerminalId);
  const paneTrees = useStore((s) => s.paneTrees);
  const repos = useStore((s) => s.repos);
  const workspacesByRepo = useStore((s) => s.workspacesByRepo);
  const notifications = useStore((s) => s.config?.notifications);
  const keybindings = useStore((s) => s.config?.keybindings);
  const openSettingsTab = useStore((s) => s.openSettingsTab);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const silenced = notifications?.silenced === true;
  const mutedWorkspacePaths = notifications?.mutedWorkspacePaths ?? EMPTY_MUTED;
  const nextAgentShortcut = useMemo(() => {
    const override = keybindings?.["attention.next"];
    const stroke =
      override === undefined
        ? getCommand("attention.next")?.defaultKeybinding
        : override;
    return stroke ? formatKeystroke(stroke) : "";
  }, [keybindings]);

  const items = useMemo(
    () =>
      buildAttentionList({
        attentionByTerminalId,
        paneTrees,
        repos,
        workspacesByRepo,
        mutedWorkspacePaths,
      }),
    [attentionByTerminalId, paneTrees, repos, workspacesByRepo, mutedWorkspacePaths],
  );

  const needsInput = useMemo(
    () => items.filter((i) => i.state === "needs_input"),
    [items],
  );
  const doneUnseen = useMemo(
    () => items.filter((i) => i.state === "done_unseen"),
    [items],
  );
  const working = useMemo(
    () => items.filter((i) => i.state === "working"),
    [items],
  );

  const waitingCount = needsInput.length + doneUnseen.length;
  const multipleRepos = repos.length > 1;

  return (
    <div className="flex flex-col h-full select-none bg-[var(--ctp-mantle)]">
      {/* Header */}
      <div
        className="flex items-center justify-between px-3 py-2 flex-shrink-0 border-b"
        style={{ borderColor: "var(--ctp-surface0)" }}
      >
        <div className="flex flex-col min-w-0">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ctp-text)]">
            Attention
          </span>
          <span className="text-[10px] text-[var(--ctp-overlay1)]">
            {waitingCount} waiting · {working.length} working
          </span>
        </div>
        <div className="flex items-center gap-1">
          {doneUnseen.length > 0 && (
            <button
              type="button"
              onClick={() => api.markAllSeen()}
              className="px-1.5 py-0.5 rounded text-[10px] text-[var(--ctp-subtext0)] hover:text-[var(--ctp-text)] hover:bg-[var(--ctp-surface0)] transition-colors"
              title="Clear all unseen finished indicators"
            >
              Mark seen
            </button>
          )}
          <button
            type="button"
            onClick={() => openSettingsTab("notifications")}
            className="p-1 rounded text-[var(--ctp-overlay1)] hover:text-[var(--ctp-text)] hover:bg-[var(--ctp-surface0)] transition-colors"
            title="Notification settings"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 16 16" fill="currentColor">
              <path d="M8 4.754a3.246 3.246 0 1 0 0 6.492 3.246 3.246 0 0 0 0-6.492zM5.754 8a2.246 2.246 0 1 1 4.492 0 2.246 2.246 0 0 1-4.492 0z" />
              <path d="M9.796 1.343c-.527-1.79-3.065-1.79-3.592 0l-.094.319a.873.873 0 0 1-1.255.52l-.292-.16c-1.64-.892-3.433.902-2.54 2.541l.159.292a.873.873 0 0 1-.52 1.255l-.319.094c-1.79.527-1.79 3.065 0 3.592l.319.094a.873.873 0 0 1 .52 1.255l-.16.292c-.892 1.64.901 3.434 2.541 2.54l.292-.159a.873.873 0 0 1 1.255.52l.094.319c.527 1.79 3.065 1.79 3.592 0l.094-.319a.873.873 0 0 1 1.255-.52l.292.16c1.64.893 3.434-.902 2.54-2.541l-.159-.292a.873.873 0 0 1 .52-1.255l.319-.094c1.79-.527 1.79-3.065 0-3.592l-.319-.094a.873.873 0 0 1-.52-1.255l.16-.292c.893-1.64-.902-3.433-2.541-2.54l-.292.159a.873.873 0 0 1-1.255-.52l-.094-.319z" />
            </svg>
          </button>
        </div>
      </div>

      {/* Silenced banner */}
      {silenced && (
        <div
          className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] border-b"
          style={{
            backgroundColor: "var(--ctp-surface0)",
            borderColor: "var(--ctp-surface1)",
            color: "var(--ctp-subtext0)",
          }}
        >
          <span>Notifications silenced</span>
          <button
            type="button"
            onClick={() => void toggleSilenceNotifications()}
            className="text-[11px] font-medium hover:underline"
            style={{ color: "var(--ctp-blue)" }}
          >
            Restore
          </button>
        </div>
      )}

      {/* List */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden py-2">
        {items.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full px-4 text-center gap-1.5">
            <span className="text-[12px] text-[var(--ctp-subtext0)]">
              No agents waiting on you
            </span>
            <span className="text-[11px] text-[var(--ctp-overlay0)]">
              Active and waiting Claude, Codex, and Antigravity tabs appear here.
            </span>
          </div>
        ) : (
          <>
            <AttentionSection
              title="Needs Input"
              items={needsInput}
              now={now}
              multipleRepos={multipleRepos}
              onSelect={(item) => focusAgentTab(item.workspacePath, item.terminalId)}
              onToggleMute={(wsPath) => void toggleWorkspaceMuted(wsPath)}
            />
            <AttentionSection
              title="Done — Unseen"
              items={doneUnseen}
              now={now}
              multipleRepos={multipleRepos}
              onSelect={(item) => focusAgentTab(item.workspacePath, item.terminalId)}
              onToggleMute={(wsPath) => void toggleWorkspaceMuted(wsPath)}
            />
            <AttentionSection
              title="Working"
              items={working}
              now={now}
              multipleRepos={multipleRepos}
              onSelect={(item) => focusAgentTab(item.workspacePath, item.terminalId)}
              onToggleMute={(wsPath) => void toggleWorkspaceMuted(wsPath)}
            />
          </>
        )}
      </div>

      {/* Footer shortcut hint */}
      {nextAgentShortcut && (
        <div
          className="px-3 py-1.5 text-[10px] text-[var(--ctp-overlay0)] border-t flex items-center justify-between flex-shrink-0"
          style={{ borderColor: "var(--ctp-surface0)" }}
        >
          <span>Next waiting agent</span>
          <span className="font-mono px-1 py-0.5 rounded bg-[var(--ctp-surface0)] text-[var(--ctp-subtext0)]">
            {nextAgentShortcut}
          </span>
        </div>
      )}
    </div>
  );
}
