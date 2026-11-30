// ============================================================
// usePRActions — the workspace's PR workflow (open / update / link /
// view / review), formerly the "PR" dropdown in WorkspaceToolbar.
// Returns handlers plus the dialogs they open, which the caller renders.
// ============================================================

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { PaneTabKind, VCSType } from "../../../../shared/ipc-types";
import type { OpenPRState, VCSFileEntry } from "../../../../shared/ipc-types";
import { createTab, createPane, createLeaf, createSplit, toNodeState } from "../../models/pane-node";
import { useStore } from "../../state/store";
import { addTab } from "../../state/actions";
import { api } from "../../state/rpc-client";
import { PRReviewDialog } from "../pr/PRReviewDialog";
import { OpenPRDialog } from "../pr/OpenPRDialog";
import { UncommittedChangesDialog } from "../pr/UncommittedChangesDialog";

/** Open a URL in a new browser tab in the focused pane. */
export function openInBrowserTab(url: string, label = "Browser"): void {
  const paneId = useStore.getState().focusedPaneId;
  if (!paneId) return;
  addTab(paneId, createTab(PaneTabKind.Browser, label, { browserURL: url }));
}

export interface PRActions {
  prState: OpenPRState | null;
  prError: string | null;
  clearError: () => void;
  openOrUpdatePR: () => void;
  linkPR: () => void;
  viewPRInBrowser: () => void;
  reviewPR: () => void;
  dialogs: ReactNode;
}

export function usePRActions(workspacePath: string): PRActions {
  const workspacesByRepo = useStore((s) => s.workspacesByRepo);
  const repos = useStore((s) => s.repos);

  const [showPRReview, setShowPRReview] = useState(false);
  const [prReviewLoading, setPrReviewLoading] = useState(false);
  const [prReviewError, setPrReviewError] = useState<string | null>(null);
  const [showOpenPR, setShowOpenPR] = useState(false);
  const [showLinkPR, setShowLinkPR] = useState(false);
  const [linkPRUrl, setLinkPRUrl] = useState("");
  const [prState, setPrState] = useState<OpenPRState | null>(null);
  const [prError, setPrError] = useState<string | null>(null);
  const [vcsType, setVcsType] = useState<VCSType>(VCSType.Git);
  const [dirtyFiles, setDirtyFiles] = useState<VCSFileEntry[] | null>(null);
  const [showDirtyDialog, setShowDirtyDialog] = useState(false);

  const workspace = useMemo(() => {
    for (const workspaces of Object.values(workspacesByRepo)) {
      const found = workspaces.find((ws) => ws.path === workspacePath);
      if (found) return found;
    }
    return null;
  }, [workspacesByRepo, workspacePath]);

  const repoId = useMemo(() => {
    if (!workspace) return null;
    return repos.find((r) => r.path === workspace.repoPath)?.id ?? null;
  }, [workspace, repos]);

  useEffect(() => {
    api.getOpenPRState(workspacePath).then((state: OpenPRState | null) => setPrState(state));
    if (workspace?.repoPath) {
      api.getVCSType(workspace.repoPath).then((type: VCSType) => setVcsType(type));
    }
  }, [workspacePath, workspace?.repoPath]);

  const viewPRInBrowser = useCallback(async () => {
    setPrError(null);
    if (prState?.prURL) {
      openInBrowserTab(prState.prURL, "PR");
      return;
    }
    try {
      const result = await api.lookupPRUrl(workspacePath);
      if ("error" in result) {
        setPrError(result.error);
        return;
      }
      openInBrowserTab(result.url, "PR");
      const newState: OpenPRState = { prURL: result.url };
      setPrState(newState);
      api.setOpenPRState(workspacePath, newState);
    } catch (err) {
      setPrError(err instanceof Error ? err.message : String(err));
    }
  }, [workspacePath, prState]);

  const openOrUpdatePR = useCallback(async () => {
    setPrError(null);
    if (prState) {
      try {
        const result = await api.updatePR(workspacePath);
        if (!result.success) setPrError(result.error ?? "Push failed.");
      } catch (err) {
        setPrError(err instanceof Error ? err.message : String(err));
      }
    } else if (vcsType === VCSType.Git) {
      try {
        const status = await api.getVCSStatus(workspacePath);
        if (status.files.length > 0) {
          setDirtyFiles(status.files);
          setShowDirtyDialog(true);
        } else {
          setShowOpenPR(true);
        }
      } catch {
        setShowOpenPR(true);
      }
    } else {
      setShowOpenPR(true);
    }
  }, [workspacePath, prState, vcsType]);

  const handlePRCreated = useCallback((prURL: string, bookmarkName?: string) => {
    setPrState({ prURL, bookmarkName });
    setShowOpenPR(false);
    openInBrowserTab(prURL, "PR");
  }, []);

  const handleLinkPR = useCallback(
    (url: string) => {
      const trimmed = url.trim();
      if (!trimmed) return;
      const newState: OpenPRState = { prURL: trimmed };
      setPrState(newState);
      api.setOpenPRState(workspacePath, newState);
      openInBrowserTab(trimmed, "PR");
      setShowLinkPR(false);
      setLinkPRUrl("");
    },
    [workspacePath],
  );

  const handleStartPRReview = useCallback(
    async (prNumber: number) => {
      if (!repoId) {
        setPrReviewError("Could not determine repository for this workspace.");
        return;
      }
      setPrReviewLoading(true);
      setPrReviewError(null);
      try {
        const result = await api.startPRReview(repoId, prNumber);
        if (!result.success || !result.workspace) {
          setPrReviewError(result.error ?? "Failed to create workspace.");
          setPrReviewLoading(false);
          return;
        }
        if (result.error) {
          console.warn("[PR Review] Workspace created but prepare script had issues:", result.error);
        }
        const store = useStore.getState();
        store.selectWorkspace(result.workspace.path);

        // 3-pane layout: Shell + Browser (PR URL) + Claude
        const shellTab = createTab(PaneTabKind.Shell, "Shell", { terminalId: crypto.randomUUID() });
        const shellPane = createPane(shellTab);
        const browserPane = createPane(
          createTab(PaneTabKind.Browser, "PR", { browserURL: result.prUrl ?? `https://github.com` }),
        );
        const claudePane = createPane(createTab(PaneTabKind.Claude, "Claude", { terminalId: crypto.randomUUID() }));
        const tree = createSplit([createLeaf(shellPane), createLeaf(browserPane), createLeaf(claudePane)], [1, 1, 1]);

        store.setPaneTree(result.workspace.path, tree);
        store.setFocusedPaneId(shellPane.id);
        api.notifyPaneTreeChanged(result.workspace.path, toNodeState(tree));

        setShowPRReview(false);
        setPrReviewLoading(false);
      } catch (err: any) {
        setPrReviewError(err.message ?? String(err));
        setPrReviewLoading(false);
      }
    },
    [repoId],
  );

  const dialogs = (
    <>
      {showPRReview && repoId && (
        <PRReviewDialog
          repoId={repoId}
          onStartReview={handleStartPRReview}
          onDismiss={() => {
            setShowPRReview(false);
            setPrReviewError(null);
          }}
          isLoading={prReviewLoading}
          errorMessage={prReviewError}
        />
      )}

      {showDirtyDialog && dirtyFiles && (
        <UncommittedChangesDialog
          workspacePath={workspacePath}
          files={dirtyFiles}
          onCommitted={() => {
            setShowDirtyDialog(false);
            setDirtyFiles(null);
            setShowOpenPR(true);
          }}
          onSkip={() => {
            setShowDirtyDialog(false);
            setDirtyFiles(null);
            setShowOpenPR(true);
          }}
          onCancel={() => {
            setShowDirtyDialog(false);
            setDirtyFiles(null);
          }}
        />
      )}

      {showOpenPR && workspace && (
        <OpenPRDialog
          workspacePath={workspacePath}
          workspaceName={workspace.name}
          vcsType={vcsType}
          onCreated={handlePRCreated}
          onDismiss={() => setShowOpenPR(false)}
        />
      )}

      {showLinkPR && (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15%]" onClick={() => setShowLinkPR(false)}>
          <div
            className="w-[450px] flex flex-col rounded-xl border border-[var(--ctp-surface1)] bg-[var(--ctp-surface0)] shadow-2xl overflow-hidden p-4 gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="text-sm font-semibold text-[var(--ctp-text)]">Link PR</span>
            <input
              type="text"
              value={linkPRUrl}
              onChange={(e) => setLinkPRUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleLinkPR(linkPRUrl);
                if (e.key === "Escape") setShowLinkPR(false);
              }}
              placeholder="https://github.com/owner/repo/pull/123"
              className="px-3 py-2 text-sm rounded outline-none"
              style={{
                backgroundColor: "var(--ctp-mantle)",
                color: "var(--ctp-text)",
                border: "1px solid var(--ctp-surface1)",
              }}
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowLinkPR(false)}
                className="px-3 py-1.5 text-xs rounded"
                style={{ backgroundColor: "var(--ctp-surface1)", color: "var(--ctp-text)" }}
              >
                Cancel
              </button>
              <button
                onClick={() => handleLinkPR(linkPRUrl)}
                disabled={!linkPRUrl.trim()}
                className="px-3 py-1.5 text-xs rounded"
                style={{
                  backgroundColor: "var(--ctp-blue)",
                  color: "var(--ctp-base)",
                  opacity: !linkPRUrl.trim() ? 0.5 : 1,
                }}
              >
                Open
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  return {
    prState,
    prError,
    clearError: () => setPrError(null),
    openOrUpdatePR,
    linkPR: () => {
      setShowLinkPR(true);
      setLinkPRUrl("");
    },
    viewPRInBrowser,
    reviewPR: () => {
      setPrReviewError(null);
      setShowPRReview(true);
    },
    dialogs,
  };
}
