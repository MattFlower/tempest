import { useEffect, useState, useCallback } from "react";
import type { SourceRepo, TempestWorkspace } from "../../../../shared/ipc-types";
import { useStore } from "../../state/store";
import { api } from "../../state/rpc-client";
import { allPanes } from "../../models/pane-node";
import { RepoSection } from "./RepoSection";
import { SidebarToolbar } from "./SidebarToolbar";
import { NewWorkspaceDialog } from "./NewWorkspaceDialog";
import { RepoSettingsDialog } from "./RepoSettingsDialog";
import { RenameWorkspaceDialog } from "./RenameWorkspaceDialog";
import { CloneRepoDialog } from "./CloneRepoDialog";
import { FileTreeView } from "./FileTreeView";
import { AttentionView } from "./AttentionView";

export function Sidebar() {
  const repos = useStore((s) => s.repos);
  const workspacesByRepo = useStore((s) => s.workspacesByRepo);
  const sidebarInfo = useStore((s) => s.sidebarInfo);
  const hiddenWorkspacePaths = useStore((s) => s.hiddenWorkspacePaths);
  const selectedWorkspacePath = useStore((s) => s.selectedWorkspacePath);
  const selectWorkspace = useStore((s) => s.selectWorkspace);
  const setRepos = useStore((s) => s.setRepos);
  const setWorkspaces = useStore((s) => s.setWorkspaces);
  const setWorkspaceHidden = useStore((s) => s.setWorkspaceHidden);
  const cloneRepoDialogVisible = useStore((s) => s.cloneRepoDialogVisible);
  const showCloneRepoDialog = useStore((s) => s.showCloneRepoDialog);
  const hideCloneRepoDialog = useStore((s) => s.hideCloneRepoDialog);
  const activeSidebarView = useStore((s) => s.activeSidebarView);

  const setSidebarInfo = useStore((s) => s.setSidebarInfo);
  const newWorkspaceRepoId = useStore((s) => s.newWorkspaceRepoId);
  const requestNewWorkspace = useStore((s) => s.requestNewWorkspace);

  const [addRepoError, setAddRepoError] = useState<string | null>(null);
  const [newWorkspaceRepo, setNewWorkspaceRepo] = useState<SourceRepo | null>(null);
  const [settingsRepo, setSettingsRepo] = useState<SourceRepo | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ workspace: TempestWorkspace; repo: SourceRepo } | null>(null);

  // Load repos and their workspaces on mount
  useEffect(() => {
    (async () => {
      const loadedRepos = await api.getRepos();
      setRepos(loadedRepos);
      for (const repo of loadedRepos) {
        const ws = await api.getWorkspaces(repo.id);
        setWorkspaces(repo.id, ws);
      }
    })();
  }, [setRepos, setWorkspaces]);

  // Handle menu-driven new workspace requests
  useEffect(() => {
    if (!newWorkspaceRepoId) return;
    const repo = repos.find((r) => r.id === newWorkspaceRepoId);
    if (repo) {
      setNewWorkspaceRepo(repo);
      requestNewWorkspace(null);
    }
    // Don't clear if repo not found yet — wait for repos to load
  }, [newWorkspaceRepoId, repos, requestNewWorkspace]);

  // Auto-fetch sidebar info when workspace selection changes
  useEffect(() => {
    if (!selectedWorkspacePath) return;
    api.getSidebarInfo(selectedWorkspacePath).then((info: any) => {
      if (info) setSidebarInfo(selectedWorkspacePath, info);
    });
  }, [selectedWorkspacePath, setSidebarInfo]);

  const handleAddRepo = async () => {
    setAddRepoError(null);
    const result = await api.browseDirectory("~/");
    if (!result.path) return; // user cancelled the dialog
    const addResult = await api.addRepo(result.path);
    if (addResult.success) {
      const loadedRepos = await api.getRepos();
      setRepos(loadedRepos);
      for (const repo of loadedRepos) {
        const ws = await api.getWorkspaces(repo.id);
        setWorkspaces(repo.id, ws);
      }
    } else {
      setAddRepoError(addResult.error ?? "Failed to add repository");
    }
  };

  const handleArchiveWorkspace = useCallback(async (workspace: TempestWorkspace) => {
    const { paneTrees, selectedWorkspacePath, selectWorkspace: select, workspacesByRepo } = useStore.getState();

    // Resolve the default workspace *before* archiving — the archive RPC
    // removes the workspace from the store before it returns.
    const repoId = Object.keys(workspacesByRepo).find((id) =>
      (workspacesByRepo[id] ?? []).some((w) => w.path === workspace.path)
    );
    const defaultWs = repoId
      ? (workspacesByRepo[repoId] ?? []).find((w) => w.name === "default")
      : undefined;

    // Kill all terminals in this workspace's pane tree
    const tree = paneTrees[workspace.path];
    if (tree) {
      for (const pane of allPanes(tree)) {
        for (const tab of pane.tabs) {
          if (tab.terminalId) {
            api.killTerminal({ id: tab.terminalId });
          }
        }
      }
    }

    // Archive via backend (VCS-level operation)
    await api.archiveWorkspace(workspace.id);
    setWorkspaceHidden(workspace.path, false);
    api.setWorkspaceHidden(workspace.path, false).catch(() => {});

    // If the archived workspace was focused, switch to the default workspace
    if (selectedWorkspacePath === workspace.path) {
      select(defaultWs?.path ?? null);
    }
  }, [setWorkspaceHidden]);

  const handleToggleExpanded = (repoIndex: number) => {
    const target = repos[repoIndex];
    if (!target) return;
    const nextExpanded = !target.isExpanded;
    const updated = repos.map((r, i) =>
      i === repoIndex ? { ...r, isExpanded: nextExpanded } : r
    );
    setRepos(updated);
    api.setRepoExpanded(target.id, nextExpanded);
  };

  const handleSetWorkspaceHidden = useCallback((workspace: TempestWorkspace, hidden: boolean) => {
    setWorkspaceHidden(workspace.path, hidden);
    api.setWorkspaceHidden(workspace.path, hidden).catch(() => {
      setWorkspaceHidden(workspace.path, !hidden);
    });
  }, [setWorkspaceHidden]);

  return (
    <div className="flex flex-col h-full bg-[var(--ctp-mantle)]">

      {activeSidebarView === "files" ? (
        <FileTreeView />
      ) : activeSidebarView === "attention" ? (
        <AttentionView />
      ) : (
        <>
          <div className="flex-1 overflow-y-auto overflow-x-hidden py-1 select-none">
            {addRepoError && (
              <div className="px-3 py-2 border-b border-[var(--ctp-surface0)]">
                <p className="text-[11px] text-[var(--ctp-red)]">{addRepoError}</p>
              </div>
            )}
            {repos.length === 0 ? (
              <div className="flex h-full items-center justify-center text-[12px] text-[var(--ctp-overlay0)]">
                No repositories added
              </div>
            ) : (
              repos.map((repo, index) => (
                <RepoSection
                  key={repo.id}
                  repo={repo}
                  workspaces={[...(workspacesByRepo[repo.id] ?? [])].sort((a, b) =>
                    a.name === "default" ? -1 : b.name === "default" ? 1 : 0
                  )}
                  sidebarInfo={sidebarInfo}
                  selectedWorkspacePath={selectedWorkspacePath}
                  showDivider={index > 0}
                  onSelectWorkspace={selectWorkspace}
                  onArchiveWorkspace={handleArchiveWorkspace}
                  onRenameWorkspace={(workspace) => setRenameTarget({ workspace, repo })}
                  onSetWorkspaceHidden={handleSetWorkspaceHidden}
                  onToggleExpanded={() => handleToggleExpanded(index)}
                  onNewWorkspace={() => setNewWorkspaceRepo(repo)}
                  onRefreshWorkspaces={() => {
                    api.getWorkspaces(repo.id).then((ws: TempestWorkspace[]) => setWorkspaces(repo.id, ws));
                  }}
                  onRemoveRepo={async () => {
                    await api.removeRepo(repo.id);
                    const loadedRepos = await api.getRepos();
                    setRepos(loadedRepos);
                  }}
                  onOpenSettings={() => setSettingsRepo(repo)}
                  hiddenWorkspacePaths={hiddenWorkspacePaths}
                  onRefreshSidebarInfo={(workspacePath) => {
                    api.getSidebarInfo(workspacePath).then((info: any) => {
                      if (info) setSidebarInfo(workspacePath, info);
                    });
                  }}
                />
              ))
            )}
          </div>

          <SidebarToolbar onAddRepo={handleAddRepo} onCloneRepo={showCloneRepoDialog} />
        </>
      )}

      {newWorkspaceRepo && (
        <NewWorkspaceDialog
          repo={newWorkspaceRepo}
          existingWorkspaces={workspacesByRepo[newWorkspaceRepo.id] ?? []}
          onCreated={(workspace) => {
            setNewWorkspaceRepo(null);
            selectWorkspace(workspace.path);
          }}
          onDismiss={() => setNewWorkspaceRepo(null)}
        />
      )}

      {renameTarget && (
        <RenameWorkspaceDialog
          workspace={renameTarget.workspace}
          existingWorkspaces={workspacesByRepo[renameTarget.repo.id] ?? []}
          onRenamed={(_workspace, newPath) => {
            setRenameTarget(null);
            selectWorkspace(newPath);
          }}
          onDismiss={() => setRenameTarget(null)}
        />
      )}

      {settingsRepo && (
        <RepoSettingsDialog
          repo={settingsRepo}
          onDismiss={() => setSettingsRepo(null)}
        />
      )}

      {cloneRepoDialogVisible && (
        <CloneRepoDialog
          onCloned={async () => {
            hideCloneRepoDialog();
            const loadedRepos = await api.getRepos();
            setRepos(loadedRepos);
            for (const repo of loadedRepos) {
              const ws = await api.getWorkspaces(repo.id);
              setWorkspaces(repo.id, ws);
            }
          }}
          onDismiss={hideCloneRepoDialog}
        />
      )}
    </div>
  );
}
