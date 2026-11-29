import { mkdirSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import type {
  SessionState,
  PaneNodeState,
  OpenPRState,
  WorkspacePaneState,
  FileTreeSessionState,
} from "../shared/ipc-types";
import { PaneTabKind } from "../shared/ipc-types";
import { TEMPEST_DIR } from "./config/paths";

const CURRENT_VERSION = 1;
const RECENT_FILES_LIMIT = 50;

export function filterSessionStateForKnownWorkspaces(
  state: SessionState | null,
  knownWorkspacePaths: Iterable<string>,
): SessionState | null {
  if (!state) return null;

  const known = new Set(knownWorkspacePaths);
  const isKnownPath = (path: string): boolean => {
    for (const wsPath of known) {
      if (path === wsPath || path.startsWith(`${wsPath}/`)) return true;
    }
    return false;
  };
  const isKnownCursor = (cursor: string | null | undefined): boolean => {
    if (!cursor) return true;
    if (cursor.startsWith("repo:")) return true;
    const prefixed = cursor.match(/^(workspace|dir|file|err|loading|empty):(.+)$/);
    return isKnownPath(prefixed?.[2] ?? cursor);
  };
  const workspaces: Record<string, WorkspacePaneState> = {};
  for (const [wsPath, ws] of Object.entries(state.workspaces)) {
    if (known.has(wsPath)) {
      workspaces[wsPath] = structuredClone(ws);
    }
  }
  const fileTree: FileTreeSessionState | undefined = state.fileTree
    ? {
        ...state.fileTree,
        expandedWorkspacePaths: state.fileTree.expandedWorkspacePaths?.filter((wsPath) =>
          known.has(wsPath),
        ),
        expandedDirs: state.fileTree.expandedDirs?.filter(isKnownPath),
        cursor: isKnownCursor(state.fileTree.cursor)
          ? state.fileTree.cursor
          : null,
      }
    : undefined;

  return {
    ...state,
    selectedWorkspacePath:
      state.selectedWorkspacePath && known.has(state.selectedWorkspacePath)
        ? state.selectedWorkspacePath
        : undefined,
    workspaces,
    hiddenWorkspacePaths: state.hiddenWorkspacePaths?.filter((wsPath) =>
      known.has(wsPath),
    ),
    fileTree,
  };
}

export class SessionStateManager {
  private readonly stateFilePath: string;
  private state: SessionState | null = null;
  private dirty = false;
  private mutationVersion = 0;
  private flushedVersion = 0;
  private flushInFlight: Promise<void> | null = null;
  private autoSaveTimer?: ReturnType<typeof setInterval>;

  private markDirty(): void {
    this.mutationVersion++;
    this.dirty = true;
  }

  constructor(stateDir?: string) {
    const dir = stateDir ?? TEMPEST_DIR;
    this.stateFilePath = join(dir, "session-state.json");
  }

  async load(): Promise<SessionState | null> {
    if (this.state) return this.state;
    const file = Bun.file(this.stateFilePath);
    if (!(await file.exists())) return null;

    try {
      const state = (await file.json()) as SessionState;
      if (state.version > CURRENT_VERSION) {
        console.log(
          `[SessionStateManager] Unknown state version ${state.version} (current: ${CURRENT_VERSION}). Ignoring saved state.`,
        );
        return null;
      }
      // Remove workspaces whose directories no longer exist on disk
      let cleaned = false;
      for (const wsPath of Object.keys(state.workspaces)) {
        if (!existsSync(wsPath)) {
          console.log(`[SessionStateManager] Removing stale workspace (directory gone): ${wsPath}`);
          delete state.workspaces[wsPath];
          cleaned = true;
        }
      }

      // Migrate legacy `recentFiles` from inside WorkspacePaneState to the
      // top-level map. Older builds nested it; new builds keep it separate so
      // savePaneState can't clobber it. Safe to remove this branch later.
      const recentMap = state.recentFilesByWorkspace ?? {};
      for (const [wsPath, ws] of Object.entries(state.workspaces)) {
        const legacy = (ws as { recentFiles?: string[] }).recentFiles;
        if (legacy && legacy.length > 0 && !recentMap[wsPath]) {
          recentMap[wsPath] = legacy;
          cleaned = true;
        }
        delete (ws as { recentFiles?: string[] }).recentFiles;
      }
      if (Object.keys(recentMap).length > 0) {
        state.recentFilesByWorkspace = recentMap;
      }

      // Clear selected workspace if its directory is gone
      if (state.selectedWorkspacePath && !existsSync(state.selectedWorkspacePath)) {
        console.log(`[SessionStateManager] Clearing stale selected workspace: ${state.selectedWorkspacePath}`);
        state.selectedWorkspacePath = undefined;
        cleaned = true;
      }

      if (state.hiddenWorkspacePaths) {
        const existingHidden = state.hiddenWorkspacePaths.filter((wsPath) => existsSync(wsPath));
        if (existingHidden.length !== state.hiddenWorkspacePaths.length) {
          state.hiddenWorkspacePaths = existingHidden;
          cleaned = true;
        }
      }

      this.state = state;
      if (cleaned) {
        this.markDirty();
      }
      return state;
    } catch (err) {
      console.log(
        `[SessionStateManager] Failed to load state: ${err}. Renaming corrupt file.`,
      );
      this.renameCorruptFile();
      return null;
    }
  }

  /** Track which workspace the user last had selected. */
  setSelectedWorkspacePath(path: string): void {
    this.ensureState();
    this.state!.selectedWorkspacePath = path;
    this.markDirty();
  }

  savePaneState(workspacePath: string, paneTree: PaneNodeState): void {
    this.ensureState();
    const existing = this.state!.workspaces[workspacePath];
    this.state!.workspaces[workspacePath] = {
      workspacePath,
      paneTree,
      prState: existing?.prState,
    };
    this.state!.savedAt = new Date().toISOString();
    this.markDirty();
  }

  savePRState(workspacePath: string, prState: OpenPRState | null): void {
    this.ensureState();
    const existing = this.state!.workspaces[workspacePath];
    if (existing) {
      existing.prState = prState ?? undefined;
    }
    this.markDirty();
  }

  getPRState(workspacePath: string): OpenPRState | null {
    return this.state?.workspaces[workspacePath]?.prState ?? null;
  }

  recordRecentFile(workspacePath: string, filePath: string): void {
    if (!filePath) return;
    this.ensureState();
    const map = this.state!.recentFilesByWorkspace ?? {};
    const previous = map[workspacePath] ?? [];
    const next = [filePath, ...previous.filter((p) => p !== filePath)].slice(0, RECENT_FILES_LIMIT);
    map[workspacePath] = next;
    this.state!.recentFilesByWorkspace = map;
    this.markDirty();
  }

  getRecentFiles(workspacePath: string): string[] {
    return this.state?.recentFilesByWorkspace?.[workspacePath] ?? [];
  }

  getPaneState(workspacePath: string): PaneNodeState | null {
    return this.state?.workspaces[workspacePath]?.paneTree ?? null;
  }

  /** Snapshot map of workspacePath -> pane tree for fan-out walks. */
  getAllPaneStates(): Record<string, PaneNodeState> {
    const out: Record<string, PaneNodeState> = {};
    if (!this.state) return out;
    for (const [wsPath, ws] of Object.entries(this.state.workspaces)) {
      if (ws.paneTree) out[wsPath] = ws.paneTree;
    }
    return out;
  }

  isRepoCollapsed(repoId: string): boolean {
    return this.state?.collapsedRepoIds?.includes(repoId) ?? false;
  }

  saveFileTreeState(fileTree: FileTreeSessionState): void {
    this.ensureState();
    this.state!.fileTree = fileTree;
    this.markDirty();
  }

  getFileTreeState(): FileTreeSessionState | null {
    return this.state?.fileTree ?? null;
  }

  setRepoCollapsed(repoId: string, collapsed: boolean): void {
    this.ensureState();
    const current = new Set(this.state!.collapsedRepoIds ?? []);
    if (collapsed) {
      if (current.has(repoId)) return;
      current.add(repoId);
    } else {
      if (!current.has(repoId)) return;
      current.delete(repoId);
    }
    this.state!.collapsedRepoIds = Array.from(current);
    this.markDirty();
  }

  setWorkspaceHidden(workspacePath: string, hidden: boolean): void {
    this.ensureState();
    const current = new Set(this.state!.hiddenWorkspacePaths ?? []);
    if (hidden) {
      if (current.has(workspacePath)) return;
      current.add(workspacePath);
    } else {
      if (!current.has(workspacePath)) return;
      current.delete(workspacePath);
    }
    this.state!.hiddenWorkspacePaths = Array.from(current);
    this.markDirty();
  }

  /**
   * Walk the persisted pane tree for a workspace and return the first
   * Claude tab's sessionId. Both the uppercase (`sessionID`) and lowercase
   * (`sessionId`) field names are accepted to match PaneTabState.
   */
  getFirstClaudeSessionId(workspacePath: string): string | null {
    const ws = this.state?.workspaces[workspacePath];
    if (!ws) return null;

    const walk = (node: PaneNodeState | undefined): string | null => {
      if (!node) return null;
      if (node.type === "leaf") {
        for (const tab of node.pane.tabs) {
          if (tab.kind !== PaneTabKind.Claude) continue;
          const id = tab.sessionID ?? tab.sessionId;
          if (id) return id;
        }
        return null;
      }
      for (const child of node.children) {
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };

    return walk(ws.paneTree);
  }

  /**
   * Update shellCwd on terminal tabs in all stored pane trees using a
   * terminalId -> cwd map. Scrollback is no longer persisted here; it lives
   * in ScrollbackStore (`scrollback/<terminalId>.json`).
   */
  updateShellCwds(cwds: Map<string, string>): void {
    if (!this.state || cwds.size === 0) return;

    const enrichNode = (node: any): void => {
      if (!node) return;
      if (node.type === "leaf" && node.pane?.tabs) {
        for (const tab of node.pane.tabs) {
          if (!tab.terminalId) continue;
          const cwd = cwds.get(tab.terminalId);
          if (cwd) tab.shellCwd = cwd;
        }
      } else if (node.type === "split" && node.children) {
        for (const child of node.children) enrichNode(child);
      }
    };

    for (const ws of Object.values(this.state.workspaces)) {
      enrichNode(ws.paneTree);
    }
    this.markDirty();
  }

  /**
   * Stamp `unseenDone` on terminal tabs across all stored pane trees so
   * "done, not yet seen" markers survive an app restart accurately.
   */
  updateUnseenDone(unseenTerminalIds: ReadonlySet<string>): boolean {
    if (!this.state) return false;

    let changed = false;
    const walk = (node: any): void => {
      if (!node) return;
      if (node.type === "leaf" && node.pane?.tabs) {
        for (const tab of node.pane.tabs) {
          if (!tab.terminalId) continue;
          const shouldBeUnseen = unseenTerminalIds.has(tab.terminalId);
          if (shouldBeUnseen && !tab.unseenDone) {
            tab.unseenDone = true;
            changed = true;
          } else if (!shouldBeUnseen && tab.unseenDone) {
            delete tab.unseenDone;
            changed = true;
          }
        }
      } else if (node.type === "split" && node.children) {
        for (const child of node.children) walk(child);
      }
    };

    for (const ws of Object.values(this.state.workspaces)) {
      walk(ws.paneTree);
    }
    if (changed) this.markDirty();
    return changed;
  }

  /**
   * Walk every pane tree and extract inline scrollbackContent entries as a
   * map keyed by terminalId. Used once at load to migrate pre-split state
   * into ScrollbackStore. Mutates state to strip the inline fields and
   * marks it dirty.
   */
  extractInlineScrollback(): Map<string, { scrollback: string; cwd?: string }> {
    const out = new Map<string, { scrollback: string; cwd?: string }>();
    if (!this.state) return out;

    let found = false;
    const walk = (node: any): void => {
      if (!node) return;
      if (node.type === "leaf" && node.pane?.tabs) {
        for (const tab of node.pane.tabs) {
          if (tab.terminalId && typeof tab.scrollbackContent === "string") {
            out.set(tab.terminalId, {
              scrollback: tab.scrollbackContent,
              cwd: tab.shellCwd,
            });
            delete tab.scrollbackContent;
            found = true;
          }
        }
      } else if (node.type === "split" && node.children) {
        for (const child of node.children) walk(child);
      }
    };

    for (const ws of Object.values(this.state.workspaces)) {
      walk(ws.paneTree);
    }

    if (found) this.markDirty();
    return out;
  }

  /** Collect all terminalIds currently referenced in any workspace's pane tree. */
  collectLiveTerminalIds(): Set<string> {
    const out = new Set<string>();
    if (!this.state) return out;

    const walk = (node: any): void => {
      if (!node) return;
      if (node.type === "leaf" && node.pane?.tabs) {
        for (const tab of node.pane.tabs) {
          if (tab.terminalId) out.add(tab.terminalId);
        }
      } else if (node.type === "split" && node.children) {
        for (const child of node.children) walk(child);
      }
    };

    for (const ws of Object.values(this.state.workspaces)) {
      walk(ws.paneTree);
    }
    return out;
  }

  migrateWorkspacePath(oldPath: string, newPath: string): void {
    if (!this.state) return;

    const wsState = this.state.workspaces[oldPath];
    if (wsState) {
      delete this.state.workspaces[oldPath];
      wsState.workspacePath = newPath;
      this.state.workspaces[newPath] = wsState;
    }

    if (this.state.selectedWorkspacePath === oldPath) {
      this.state.selectedWorkspacePath = newPath;
    }

    if (this.state.hiddenWorkspacePaths?.includes(oldPath)) {
      this.state.hiddenWorkspacePaths = this.state.hiddenWorkspacePaths.map((p) =>
        p === oldPath ? newPath : p,
      );
    }

    this.markDirty();
  }

  private ensureState(): void {
    if (!this.state) {
      this.state = {
        version: CURRENT_VERSION,
        savedAt: new Date().toISOString(),
        workspaces: {},
      };
    }
  }

  startAutoSave(intervalMs = 30_000): void {
    this.stopAutoSave();
    this.autoSaveTimer = setInterval(() => this.flush(), intervalMs);
  }

  stopAutoSave(): void {
    if (this.autoSaveTimer) {
      clearInterval(this.autoSaveTimer);
      this.autoSaveTimer = undefined;
    }
  }

  async flush(): Promise<void> {
    while (this.flushInFlight) {
      await this.flushInFlight;
      if (!this.dirty) return;
    }
    if (!this.dirty || !this.state) return;

    const run = async (): Promise<void> => {
      while (this.dirty && this.state) {
        const targetVersion = this.mutationVersion;
        const serialized = JSON.stringify(this.state, null, 2);
        try {
          const dir = join(this.stateFilePath, "..");
          mkdirSync(dir, { recursive: true });
          await Bun.write(this.stateFilePath, serialized);
          this.flushedVersion = targetVersion;
          this.dirty = this.mutationVersion > this.flushedVersion;
        } catch (err) {
          // Keep dirty=true so a later flush can retry persisting state.
          this.markDirty();
          console.log(`[SessionStateManager] Auto-save failed: ${err}`);
          break;
        }
      }
    };

    const promise = run();
    this.flushInFlight = promise;
    try {
      await promise;
    } finally {
      if (this.flushInFlight === promise) {
        this.flushInFlight = null;
      }
    }
  }

  private renameCorruptFile(): void {
    if (!existsSync(this.stateFilePath)) return;
    const timestamp = new Date()
      .toISOString()
      .replace(/:/g, "-");
    const corruptName = `session-state.${timestamp}.corrupt`;
    const corruptPath = join(this.stateFilePath, "..", corruptName);
    try {
      renameSync(this.stateFilePath, corruptPath);
    } catch {
      // Ignore rename failures
    }
  }
}
