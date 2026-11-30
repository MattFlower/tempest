import { memo, useCallback, useMemo } from "react";
import { PaneTabKind, EditorType } from "../../../../shared/ipc-types";
import type { Pane, PaneTab } from "../../models/pane-node";
import { useStore } from "../../state/store";
import { TabBar } from "./TabBar";
import { PaneDropZone } from "./PaneDropZone";
import { TerminalPane } from "../terminal/TerminalPane";
import { BrowserPane } from "../browser/BrowserPane";
import { HistoryViewer } from "../history/HistoryViewer";
import { MarkdownViewer } from "../markdown/MarkdownViewer";
import { CodeReviewView } from "../code-review/CodeReviewView";
import { EditorPane } from "../editor/EditorPane";
import { ImageViewerPane } from "../image/ImageViewerPane";
import { KeymapHelp } from "../help/KeymapHelp";
import { closeTab } from "../../state/actions";

/** Resolve the source repo path for a workspace (for per-repo bookmarks). */
function useRepoPath(workspacePath: string): string {
  return useStore((s) => {
    for (const workspaces of Object.values(s.workspacesByRepo)) {
      const ws = workspaces.find((w) => w.path === workspacePath);
      if (ws) return ws.repoPath;
    }
    return workspacePath; // fallback
  });
}

interface PaneViewProps {
  pane: Pane;
  workspacePath: string;
  isVisible: boolean;
}

function TabContent({ tab, paneId, isFocused, isVisible, workspacePath }: { tab: PaneTab; paneId: string; isFocused: boolean; isVisible: boolean; workspacePath: string }) {
  const config = useStore((s) => s.config);
  const repoPath = useRepoPath(workspacePath);
  const handleCloseRequest = useCallback(() => {
    closeTab(paneId, tab.id);
  }, [paneId, tab.id]);

  switch (tab.kind) {
    case PaneTabKind.Shell:
    case PaneTabKind.Claude:
    case PaneTabKind.Pi:
    case PaneTabKind.Codex:
    case PaneTabKind.Antigravity:
      if (!tab.terminalId) {
        return (
          <div className="flex h-full items-center justify-center text-[var(--ctp-overlay0)] text-xs">
            No terminal ID — tab not initialized
          </div>
        );
      }
      return (
        <TerminalPane
          terminalId={tab.terminalId}
          tabKind={tab.kind}
          cwd={tab.kind === PaneTabKind.Shell ? (tab.shellCwd || workspacePath || "/tmp") : (workspacePath || "/tmp")}
          workspacePath={workspacePath}
          sessionId={tab.sessionId}
          prestarted={tab.prestarted}
          reattach={tab.reattach}
          resume={tab.resume}
          isFocused={isFocused}
          isVisible={isVisible}
          onCloseRequest={handleCloseRequest}
          scrollbackContent={tab.scrollbackContent}
        />
      );
    case PaneTabKind.Browser:
      return (
        <BrowserPane
          paneId={paneId}
          tab={tab}
          repoPath={repoPath}
          isFocused={isFocused}
          isVisible={isVisible}
        />
      );
    case PaneTabKind.HistoryViewer:
      return <HistoryViewer />;
    case PaneTabKind.MarkdownViewer:
      return <MarkdownViewer filePath={tab.markdownFilePath} paneId={paneId} isFocused={isFocused} />;
    case PaneTabKind.ImageViewer:
      return <ImageViewerPane filePath={tab.imageFilePath} />;
    case PaneTabKind.PRDashboard:
      return <CodeReviewView isVisible={isVisible} mode="tab" />;
    case PaneTabKind.KeymapHelp:
      return <KeymapHelp />;
    case PaneTabKind.Editor:
      if (!tab.editorFilePath) {
        return (
          <div className="flex h-full items-center justify-center text-[var(--ctp-overlay0)] text-xs">
            Editor tab not initialized
          </div>
        );
      }
      const isMonacoEditor = tab.editorType === EditorType.Monaco ||
        (tab.editorType === undefined && config?.editor === "monaco");
      if (!tab.terminalId && !isMonacoEditor) {
        return (
          <div className="flex h-full items-center justify-center text-[var(--ctp-overlay0)] text-xs">
            Editor tab not initialized (missing terminal ID)
          </div>
        );
      }
      return (
        <EditorPane
          terminalId={tab.terminalId}
          filePath={tab.editorFilePath}
          lineNumber={tab.editorLineNumber}
          editorType={tab.editorType}
          cwd={workspacePath || "/tmp"}
          isFocused={isFocused}
          isVisible={isVisible}
          onCloseRequest={handleCloseRequest}
          sessionChanges={tab.sessionChanges}
        />
      );
    default:
      return null;
  }
}

export const PaneView = memo(function PaneView({ pane, workspacePath, isVisible }: PaneViewProps) {
  const focusedPaneId = useStore((s) => s.focusedPaneId);
  const setFocusedPaneId = useStore((s) => s.setFocusedPaneId);
  const isFocused = focusedPaneId === pane.id;

  const handleFocus = useCallback(() => {
    setFocusedPaneId(pane.id);
  }, [pane.id, setFocusedPaneId]);

  // Keep content wrappers in a stable DOM order (sorted by immutable tab.id)
  // regardless of TabBar reordering. All tab layers are `absolute inset-0`
  // stacked overlays so DOM order has no visual effect, whereas reordering DOM
  // nodes calls insertBefore(), which disconnects/reconnects <electrobun-webview>
  // (tearing down the native view and spawning a rogue 100×100 webview at 0,0
  // when hidden) and resets scroll positions in mounted tabs.
  const stableTabs = useMemo(
    () => [...pane.tabs].sort((a, b) => a.id.localeCompare(b.id)),
    [pane.tabs],
  );

  return (
    <div
      className={`
        flex flex-col h-full w-full overflow-hidden
        ${
          isFocused
            ? "border border-[var(--ctp-surface1)]"
            : "border border-[var(--ctp-surface0)]"
        }
      `}
      onMouseDown={handleFocus}
      onWheel={handleFocus}
    >
      <TabBar pane={pane} />

      {/* Content area — ZStack with opacity pattern */}
      <div className="relative flex-1 overflow-hidden">
        <PaneDropZone paneId={pane.id} tabCount={pane.tabs.length} />
        {stableTabs.map((tab) => (
          <div
            key={tab.id}
            className={`absolute inset-0 ${
              tab.id === pane.selectedTabId
                ? "opacity-100"
                : "-z-10 opacity-0 pointer-events-none"
            }`}
          >
            <TabContent
              tab={tab}
              paneId={pane.id}
              isFocused={isVisible && isFocused && tab.id === pane.selectedTabId}
              isVisible={isVisible && tab.id === pane.selectedTabId}
              workspacePath={workspacePath}
            />
          </div>
        ))}
      </div>
    </div>
  );
});
