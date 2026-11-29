import { useState } from "react";
import type { TempestWorkspace, WorkspaceSidebarInfo, DiffStats } from "../../../../shared/ipc-types";
import { WorkspaceStatus } from "../../../../shared/ipc-types";
import { useStore } from "../../state/store";
import { toggleWorkspaceMuted } from "../../state/actions";
import { OverlayWrapper } from "../../state/useOverlay";
import {
  BRANCH_HEALTH_NEUTRAL,
  branchHealthColor,
  branchHealthTooltip,
  effectiveWorkspaceStatus,
  statusDotColor,
} from "./workspaceIndicators";

interface Props {
  workspace: TempestWorkspace;
  sidebarInfo?: WorkspaceSidebarInfo;

  isSelected: boolean;
  onSelect: () => void;
  onArchive: () => void;
  onRename: () => void;
  onSetHidden: (hidden: boolean) => void;
  onRefreshDiffStats: () => void;
  isHidden?: boolean;
}

function statusLabel(workspace: TempestWorkspace): string {
  switch (workspace.status) {
    case WorkspaceStatus.Working: return "Working...";
    case WorkspaceStatus.DoneUnseen: return "Done (unseen)";
    case WorkspaceStatus.NeedsInput: return "Needs input";
    case WorkspaceStatus.Exited: return "Exited";
    case WorkspaceStatus.Error: return workspace.errorMessage ?? "Error";
    case WorkspaceStatus.Idle: return "Idle";
  }
}

function DiffStatsPill({ stats, onRefresh }: { stats: DiffStats; onRefresh: () => void }) {
  return (
    <button
      onClick={(e) => { e.stopPropagation(); onRefresh(); }}
      className="flex items-center font-mono"
      style={{
        gap: "6px",
        borderRadius: "6px",
        border: "1px solid var(--ctp-overlay1)",
        padding: "1px 6px",
        fontSize: "10px",
      }}
    >
      <span style={{ color: "var(--ctp-green)" }}>+{stats.additions}</span>
      <span style={{ color: "var(--ctp-red)" }}>-{stats.deletions}</span>
    </button>
  );
}

export function WorkspaceRow({
  workspace,
  sidebarInfo,
  isSelected,
  onSelect,
  onArchive,
  onRename,
  onSetHidden,
  onRefreshDiffStats,
  isHidden = false,
}: Props) {
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

  // Hook-driven attention/activity state overrides the workspace status for display
  const activity = useStore((s) => s.workspaceActivity[workspace.path]);
  const attention = useStore((s) => s.attentionByWorkspacePath[workspace.path]);
  const isMuted = useStore((s) =>
    s.config?.notifications?.mutedWorkspacePaths?.includes(workspace.path) ?? false,
  );
  const effectiveStatus = effectiveWorkspaceStatus(workspace.status, activity, attention);

  const dotColor = statusDotColor[effectiveStatus] ?? "var(--ctp-overlay0)";
  const isIdle = effectiveStatus === WorkspaceStatus.Idle;
  const isDoneUnseen = effectiveStatus === WorkspaceStatus.DoneUnseen;
  const isNeedsInput = effectiveStatus === WorkspaceStatus.NeedsInput;
  const secondaryParts = [sidebarInfo?.bookmarkName, statusLabel({ ...workspace, status: effectiveStatus })].filter(Boolean).join(" \u00B7 ");

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onContextMenu={(e) => {
        e.preventDefault();
        setContextMenu({ x: e.clientX, y: e.clientY });
      }}
      className={`group flex flex-col gap-1 rounded-md px-3 pl-4 py-2.5 cursor-pointer ${
        isSelected
          ? "bg-[var(--ctp-surface0)]"
          : "hover:bg-[var(--ctp-surface0)]/50"
      } ${isHidden ? "opacity-75" : ""}`}
    >
      {/* Context menu */}
      {contextMenu && (
        <OverlayWrapper>
          <div className="fixed inset-0 z-50" onClick={() => setContextMenu(null)} />
          <div
            className="fixed z-50 min-w-[180px] rounded-lg border border-[var(--ctp-surface1)] bg-[var(--ctp-surface0)] py-1 shadow-xl"
            style={{ left: contextMenu.x, top: contextMenu.y }}
          >
            <button
              onClick={() => { setContextMenu(null); onRefreshDiffStats(); }}
              className="w-full text-left px-3 py-1.5 text-[12px] text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)]"
            >
              Refresh
            </button>
            {workspace.name !== "default" && (
              <>
                <button
                  onClick={() => { setContextMenu(null); onRename(); }}
                  className="w-full text-left px-3 py-1.5 text-[12px] text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)]"
                >
                  Rename...
                </button>
              </>
            )}
            <button
              onClick={() => { setContextMenu(null); onSetHidden(!isHidden); }}
              className="w-full text-left px-3 py-1.5 text-[12px] text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)]"
            >
              {isHidden ? "Show Workspace" : "Hide Workspace"}
            </button>
            <button
              onClick={() => { setContextMenu(null); void toggleWorkspaceMuted(workspace.path); }}
              className="w-full text-left px-3 py-1.5 text-[12px] text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)]"
            >
              {isMuted ? "Unmute Notifications" : "Mute Notifications"}
            </button>
            {workspace.name !== "default" && (
              <>
                <div className="h-px bg-[var(--ctp-surface1)] mx-2 my-1" />
                <button
                  onClick={() => { setContextMenu(null); onArchive(); }}
                  className="w-full text-left px-3 py-1.5 text-[12px] text-[var(--ctp-red)] hover:bg-[var(--ctp-surface1)]"
                >
                  Delete Workspace
                </button>
              </>
            )}
          </div>
        </OverlayWrapper>
      )}
      {/* Line 1: branch icon + name + diff stats */}
      <div className="flex items-center gap-1.5 min-w-0">
        <svg
          className="w-3.5 h-3.5 flex-shrink-0"
          style={{ color: sidebarInfo?.branchHealth ? branchHealthColor[sidebarInfo.branchHealth] : BRANCH_HEALTH_NEUTRAL }}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <title>{sidebarInfo?.branchHealth ? branchHealthTooltip[sidebarInfo.branchHealth] : ""}</title>
          <circle cx="5" cy="3.5" r="1.5" />
          <circle cx="5" cy="12.5" r="1.5" />
          <circle cx="11" cy="6" r="1.5" />
          <path d="M5 5v6" />
          <path d="M9.5 6C8 6 5 6.5 5 8.5" />
        </svg>
        <span
          className="truncate text-[13px] font-semibold text-[var(--ctp-text)]"
          title={workspace.path}
        >
          {workspace.name}
        </span>
        {isMuted && (
          <svg
            className="w-3 h-3 flex-shrink-0 text-[var(--ctp-overlay0)]"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <title>Notifications muted for this workspace</title>
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
            <path d="M8.7 3.7A6 6 0 0 1 18 8c0 3.5 1.1 5.3 2 6" />
            <path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 4-1.5 6-2 7h11" />
            <line x1="2" y1="2" x2="22" y2="22" />
          </svg>
        )}
        <span className="flex-1" />
        {sidebarInfo?.diffStats && (sidebarInfo.diffStats.additions > 0 || sidebarInfo.diffStats.deletions > 0) && (
          <DiffStatsPill stats={sidebarInfo.diffStats} onRefresh={onRefreshDiffStats} />
        )}
      </div>

      {/* Line 2: status dot + secondary info + shortcut */}
      <div className="flex items-center gap-1 pl-5 min-w-0">
        <span
          className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${
            isNeedsInput ? "animate-pulse" : ""
          }`}
          style={{ backgroundColor: dotColor, opacity: isIdle ? 0.3 : 1 }}
        />
        <span
          className="truncate text-[11px]"
          style={{
            color: isNeedsInput
              ? "var(--ctp-red)"
              : isDoneUnseen
                ? "var(--ctp-blue)"
                : "var(--ctp-overlay1)",
            fontWeight: isNeedsInput || isDoneUnseen ? 500 : undefined,
          }}
        >
          {secondaryParts}
        </span>
        <span className="flex-1" />
      </div>
    </div>
  );
}
