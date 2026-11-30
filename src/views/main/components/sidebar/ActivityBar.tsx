import { useStore } from "../../state/store";
import { ViewMode, type SidebarView } from "../../../../shared/ipc-types";
import { toggleRunPane, hydrateRunPaneForWorkspace } from "../../state/run-pane-actions";
import { useEffect } from "react";

type AccentColor = "blue" | "green";

interface IconButtonProps {
  title: string;
  isActive: boolean;
  onClick: () => void;
  disabled?: boolean;
  accent?: AccentColor;
  children: React.ReactNode;
}

function IconButton({ title, isActive, onClick, disabled = false, accent = "blue", children }: IconButtonProps) {
  const accentVar = accent === "green" ? "var(--ctp-green)" : "var(--ctp-blue)";
  const activeText = accent === "green" ? "text-[var(--ctp-green)]" : "text-[var(--ctp-text)]";
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={isActive}
      disabled={disabled}
      onClick={onClick}
      className={[
        "relative w-8 h-8 flex items-center justify-center rounded transition-colors",
        disabled
          ? "text-[var(--ctp-overlay0)] cursor-not-allowed"
          : isActive
            ? `bg-[var(--ctp-surface0)] ${activeText}`
            : "text-[var(--ctp-overlay1)] hover:text-[var(--ctp-text)] hover:bg-[var(--ctp-surface0)]/50",
      ].join(" ")}
    >
      {isActive && !disabled && (
        <span
          aria-hidden
          className="absolute left-0 top-1 bottom-1 w-[2px] rounded-r"
          style={{ backgroundColor: accentVar }}
        />
      )}
      {children}
    </button>
  );
}

function Divider() {
  return (
    <div
      className="w-5 h-px my-1"
      style={{ backgroundColor: "var(--ctp-surface0)" }}
      aria-hidden
    />
  );
}

export function ActivityBar() {
  const activeSidebarView = useStore((s) => s.activeSidebarView);
  const sidebarVisible = useStore((s) => s.sidebarVisible);
  const activateSidebarView = useStore((s) => s.activateSidebarView);
  const setActiveSidebarView = useStore((s) => s.setActiveSidebarView);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const selectedWorkspacePath = useStore((s) => s.selectedWorkspacePath);
  const viewMode = useStore((s) =>
    selectedWorkspacePath
      ? (s.workspaceViewMode[selectedWorkspacePath] ?? ViewMode.Terminal)
      : ViewMode.Terminal,
  );
  const setViewMode = useStore((s) => s.setViewMode);
  const progressActive = useStore((s) => s.progressViewActive);
  const setProgressActive = useStore((s) => s.setProgressViewActive);
  const scheduledWorkActive = useStore((s) => s.scheduledWorkViewActive);
  const setScheduledWorkActive = useStore((s) => s.setScheduledWorkViewActive);
  const codeReviewActive = useStore((s) => s.codeReviewViewActive);
  const setCodeReviewActive = useStore((s) => s.setCodeReviewViewActive);
  const clearAppOverlays = useStore((s) => s.clearAppOverlays);
  const appOverlayActive = progressActive || scheduledWorkActive || codeReviewActive;
  const runPaneVisible = useStore((s) =>
    selectedWorkspacePath ? (s.runPaneVisible[selectedWorkspacePath] ?? false) : false,
  );
  const attentionByTerminalId = useStore((s) => s.attentionByTerminalId);
  const mutedWorkspacePaths = useStore(
    (s) => s.config?.notifications?.mutedWorkspacePaths,
  );
  const mutedSet = mutedWorkspacePaths?.length
    ? new Set(mutedWorkspacePaths)
    : null;
  const attentionCounts = Object.values(attentionByTerminalId).reduce(
    (acc, rec) => {
      if (mutedSet && rec.workspacePath && mutedSet.has(rec.workspacePath)) {
        return acc;
      }
      if (rec.state === "needs_input") acc.needsInput++;
      else if (rec.state === "done_unseen") acc.doneUnseen++;
      return acc;
    },
    { needsInput: 0, doneUnseen: 0 },
  );
  const waitingTotal = attentionCounts.needsInput + attentionCounts.doneUnseen;

  useEffect(() => {
    if (selectedWorkspacePath) {
      hydrateRunPaneForWorkspace(selectedWorkspacePath);
    }
  }, [selectedWorkspacePath]);

  const isSidebarViewActive = (view: SidebarView) =>
    !appOverlayActive && sidebarVisible && activeSidebarView === view;

  // The app-level views (Progress / Scheduled Work / Code Review) are
  // mutually exclusive; the store setters close the others.
  const handleToggleProgress = () => setProgressActive(!progressActive);
  const handleToggleScheduledWork = () => setScheduledWorkActive(!scheduledWorkActive);
  const handleToggleCodeReview = () => setCodeReviewActive(!codeReviewActive);

  // The top view icons act as a radio group: activating one deactivates the
  // others. Workspaces/Files control sidebar visibility, VCS controls
  // viewMode, the app-level views are their own flags — without the
  // cross-clearing below, two icons from different groups could light up at once.
  const handleShowSidebarView = (view: SidebarView) => {
    const forceShow = appOverlayActive || (!!selectedWorkspacePath && viewMode !== ViewMode.Terminal);
    if (appOverlayActive) clearAppOverlays();
    if (selectedWorkspacePath && viewMode !== ViewMode.Terminal) {
      setViewMode(selectedWorkspacePath, ViewMode.Terminal);
    }
    if (forceShow) {
      setActiveSidebarView(view);
      if (!sidebarVisible) toggleSidebar();
      return;
    }
    activateSidebarView(view);
  };

  // Clicking the currently-active VCS icon returns the workspace to
  // Terminal mode; otherwise we enter the mode and close the sidebar so the
  // Workspaces/Files icon deactivates.
  const handleSelectMode = (mode: ViewMode) => {
    if (!selectedWorkspacePath) return;
    const wasOverlay = appOverlayActive;
    if (wasOverlay) clearAppOverlays();
    const alreadyActive = !wasOverlay && viewMode === mode;
    setViewMode(selectedWorkspacePath, alreadyActive ? ViewMode.Terminal : mode);
    if (!alreadyActive && sidebarVisible) toggleSidebar();
  };

  const workspaceModeDisabled = !selectedWorkspacePath;
  const vcsActive = !appOverlayActive && viewMode === ViewMode.VCS;

  return (
    <div
      className="flex flex-col items-center flex-shrink-0 py-2 gap-1 border-r"
      style={{
        width: 40,
        backgroundColor: "var(--ctp-crust)",
        borderColor: "var(--ctp-surface0)",
      }}
    >
      <IconButton
        title="Workspaces (⌘1)"
        isActive={isSidebarViewActive("workspaces")}
        onClick={() => handleShowSidebarView("workspaces")}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <rect x="3" y="4" width="7" height="7" rx="1" />
          <rect x="14" y="4" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <rect x="14" y="14" width="7" height="7" rx="1" />
        </svg>
      </IconButton>
      <IconButton
        title="Files (⌘2)"
        isActive={isSidebarViewActive("files")}
        onClick={() => handleShowSidebarView("files")}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M3 6a2 2 0 0 1 2-2h3.3a2 2 0 0 1 1.4.6l1.4 1.4h7.9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
        </svg>
      </IconButton>
      <IconButton
        title={
          waitingTotal > 0
            ? `Attention (${waitingTotal} waiting)`
            : "Attention"
        }
        isActive={isSidebarViewActive("attention")}
        onClick={() => handleShowSidebarView("attention")}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        {waitingTotal > 0 && (
          <span
            className="absolute -top-0.5 -right-0.5 min-w-[14px] h-[14px] px-1 rounded-full flex items-center justify-center text-[9px] font-bold leading-none"
            style={{
              backgroundColor:
                attentionCounts.needsInput > 0 ? "var(--ctp-red)" : "var(--ctp-blue)",
              color: "#111111",
            }}
          >
            {waitingTotal > 99 ? "99+" : waitingTotal}
          </span>
        )}
      </IconButton>

      <Divider />

      <IconButton
        title="Progress (⌘3)"
        isActive={progressActive}
        onClick={handleToggleProgress}
      >
        {/* Stacked progress rows — evokes the Progress view's stage pipeline. */}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <line x1="4" y1="7" x2="20" y2="7" />
          <line x1="4" y1="12" x2="14" y2="12" />
          <line x1="4" y1="17" x2="17" y2="17" />
        </svg>
      </IconButton>
      <IconButton
        title="Scheduled Work"
        isActive={scheduledWorkActive}
        onClick={handleToggleScheduledWork}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="8" />
          <path d="M12 7v5l3 2" />
          <path d="M4 4l3 3" />
          <path d="M20 4l-3 3" />
        </svg>
      </IconButton>
      <IconButton
        title="Code Review (⌘4)"
        isActive={codeReviewActive}
        onClick={handleToggleCodeReview}
      >
        {/* Pull request — two commits joined by a merge arrow. */}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="6" cy="6" r="2" />
          <circle cx="6" cy="18" r="2" />
          <circle cx="18" cy="18" r="2" />
          <path d="M6 8v8" />
          <path d="M18 16V9a3 3 0 0 0-3-3h-4" />
          <path d="M13 3.5 10.5 6 13 8.5" />
        </svg>
      </IconButton>
      <IconButton
        title="VCS (⌘5)"
        isActive={vcsActive}
        onClick={() => handleSelectMode(ViewMode.VCS)}
        disabled={workspaceModeDisabled}
      >
        {/* Git-style branch icon. */}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="6" cy="6" r="2" />
          <circle cx="6" cy="18" r="2" />
          <circle cx="18" cy="8" r="2" />
          <path d="M6 8v8" />
          <path d="M18 10v1a3 3 0 0 1-3 3h-5a3 3 0 0 0-3 3" />
        </svg>
      </IconButton>

      <div className="mt-auto flex flex-col items-center gap-1 w-full">
        <Divider />
        <IconButton
          title="Toggle Run pane"
          isActive={runPaneVisible}
          onClick={() => selectedWorkspacePath && toggleRunPane(selectedWorkspacePath)}
          disabled={!selectedWorkspacePath}
          accent="green"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M10 9 L15 12 L10 15 Z" fill="currentColor" />
          </svg>
        </IconButton>
      </div>
    </div>
  );
}
