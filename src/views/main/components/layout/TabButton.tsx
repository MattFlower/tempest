import { ActivityState, PaneTabKind, ProgressState } from "../../../../shared/ipc-types";
import type { AgentAttentionState } from "../../../../shared/attention-types";
import type { PaneTab } from "../../models/pane-node";
import { selectTab, closeTab } from "../../state/actions";
import { useStore } from "../../state/store";

export interface TabDragData {
  tabId: string;
  sourcePaneId: string;
  tabKind: PaneTabKind;
  label: string;
}

export const TAB_DRAG_MIME = "application/x-tempest-tab";

function activityColor(tab: PaneTab, attention?: AgentAttentionState): string {
  if (!tab.isAlive) return "bg-[var(--ctp-yellow)]";
  if (attention === "needs_input") return "bg-[var(--ctp-red)]";
  if (attention === "done_unseen") return "bg-[var(--ctp-blue)]";
  if (attention === "working") return "bg-[var(--ctp-green)]";
  if (attention === "idle") return "bg-[var(--ctp-overlay0)]";
  switch (tab.activityState) {
    case ActivityState.Working:
      return "bg-[var(--ctp-green)]";
    case ActivityState.NeedsInput:
      return "bg-[var(--ctp-red)]";
    case ActivityState.Idle:
      return "bg-[var(--ctp-overlay0)]";
    default:
      return "bg-[var(--ctp-overlay0)]";
  }
}

// tabIcon removed — emoji icons replaced with activity dot for native feel

interface TabButtonProps {
  tab: PaneTab;
  paneId: string;
  isSelected: boolean;
}

export function TabButton({ tab, paneId, isSelected }: TabButtonProps) {
  const attention = useStore((s) =>
    tab.terminalId ? s.attentionByTerminalId[tab.terminalId]?.state : undefined,
  );
  const isWaiting = attention === "needs_input" || attention === "done_unseen";
  const handleDragStart = (e: React.DragEvent) => {
    const data: TabDragData = {
      tabId: tab.id,
      sourcePaneId: paneId,
      tabKind: tab.kind,
      label: tab.label,
    };
    e.dataTransfer.setData(TAB_DRAG_MIME, JSON.stringify(data));
    e.dataTransfer.effectAllowed = "move";
    useStore.getState().setTabDragActive(true);

    // Safety net: register a one-time capture-phase listener NOW (before any
    // DOM changes). If the source element unmounts during the drop, the React
    // onDragEnd handler won't fire, but this document-level listener will.
    document.addEventListener(
      "dragend",
      () => useStore.getState().setTabDragActive(false),
      { capture: true, once: true },
    );
  };

  const handleDragEnd = () => {
    useStore.getState().setTabDragActive(false);
  };

  const handleSelect = () => {
    const store = useStore.getState();
    if (store.isTabDragActive) store.setTabDragActive(false);
    if (store.isFileTreeDragActive) store.setFileTreeDragActive(false);
    selectTab(paneId, tab.id);
  };

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    closeTab(paneId, tab.id);
  };

  return (
    <div
      className={`
        group relative flex items-center gap-1.5 px-3 h-full min-w-0
        cursor-pointer select-none whitespace-nowrap text-sm
        transition-colors duration-100
        ${isSelected
          ? "bg-[var(--ctp-surface0)] text-[var(--ctp-text)]"
          : "text-[var(--ctp-text)] hover:bg-[var(--ctp-surface0)]/50"
        }
      `}
      draggable
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onClick={handleSelect}
    >
      {/* Activity indicator dot */}
      <div
        className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${activityColor(tab, attention)} ${
          attention === "needs_input" ? "animate-pulse" : ""
        }`}
        title={
          attention === "needs_input"
            ? "Needs input"
            : attention === "done_unseen"
              ? "Done (unseen)"
              : attention === "working"
                ? "Working"
                : undefined
        }
      />

      <span className={`truncate ${isWaiting ? "font-semibold" : ""}`}>{tab.label}</span>

      {/* Close button — visible on hover, macOS-style */}
      <button
        className="ml-0.5 w-4 h-4 flex items-center justify-center rounded opacity-0 group-hover:opacity-100 text-[10px] text-[var(--ctp-overlay0)] hover:text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)] transition-opacity"
        onClick={handleClose}
      >
        {"×"}
      </button>

      {/* Progress bar — thin line at bottom of tab */}
      {tab.progressState != null && <ProgressBar state={tab.progressState} value={tab.progressValue ?? 0} />}
    </div>
  );
}

function progressColor(state: ProgressState): string {
  switch (state) {
    case ProgressState.Set:
      return "bg-[var(--ctp-blue)]";
    case ProgressState.Error:
      return "bg-[var(--ctp-red)]";
    case ProgressState.Pause:
      return "bg-[var(--ctp-yellow)]";
    case ProgressState.Indeterminate:
      return "bg-[var(--ctp-blue)]";
    default:
      return "bg-[var(--ctp-blue)]";
  }
}

function ProgressBar({ state, value }: { state: ProgressState; value: number }) {
  const color = progressColor(state);
  const isIndeterminate = state === ProgressState.Indeterminate;

  return (
    <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-[var(--ctp-surface0)]">
      <div
        className={`h-full ${color} ${isIndeterminate ? "animate-pulse" : ""} transition-[width] duration-200`}
        style={{ width: isIndeterminate ? "100%" : `${value}%` }}
      />
    </div>
  );
}
