import { useEffect, useRef, useState, useCallback } from "react";
import { isMcpEnabled, PaneTabKind } from "../../../../shared/ipc-types";
import { TerminalInstance } from "./terminal-instance";
import { TerminalSearchBar } from "./TerminalSearchBar";
import { AgentInboxBanner } from "./AgentInboxBanner";
import {
  api,
  cancelTerminalOutputHold,
  clearTerminalOutputState,
  holdTerminalOutput,
  isTerminalOutputHeld,
  releaseTerminalOutput,
} from "../../state/rpc-client";
import {
  initTerminalDispatch,
  registerTerminal,
  unregisterTerminal,
} from "../../state/terminal-dispatch";
import {
  registerTerminalInstance,
  unregisterTerminalInstance,
  consumeTerminalMoving,
} from "../../state/terminal-registry";
import { consumePendingInput } from "../../state/pending-terminal-input";
import { updateTabLabelByTerminalId, updateTabProgressByTerminalId, updateTabCwdByTerminalId } from "../../state/actions";
import { useStore } from "../../state/store";

interface TerminalPaneProps {
  terminalId: string;
  tabKind: PaneTabKind;
  cwd: string;
  /** Owning workspace path (for shell tabs whose cwd may be a subdirectory). */
  workspacePath?: string;
  sessionId?: string;
  /** Pre-built command to run. If provided, skips the Claude/Shell command building. */
  initialCommand?: string[];
  /** PTY was already spawned by the backend (CLI/control API); attach & replay instead of spawning. */
  prestarted?: boolean;
  /** Restored tab whose terminal was still running at launch; attach to it, falling back to a normal start. */
  reattach?: boolean;
  resume?: boolean;
  isFocused: boolean;
  isVisible: boolean;
  onExit?: (exitCode: number) => void;
  onCloseRequest?: () => void;
  /** Saved scrollback content to restore on startup. */
  scrollbackContent?: string;
}

export function TerminalPane({
  terminalId,
  tabKind,
  cwd,
  workspacePath,
  sessionId,
  initialCommand,
  prestarted,
  reattach,
  resume,
  isFocused,
  isVisible,
  onExit,
  onCloseRequest,
  scrollbackContent,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<TerminalInstance | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const onCloseRequestRef = useRef(onCloseRequest);
  onCloseRequestRef.current = onCloseRequest;
  const exitedRef = useRef(false);

  // Capture initial values in refs
  const tabKindRef = useRef(tabKind);
  const cwdRef = useRef(cwd);
  const workspacePathRef = useRef(workspacePath);
  const sessionIdRef = useRef(sessionId);
  const initialCommandRef = useRef(initialCommand);
  const prestartedRef = useRef(prestarted);
  const reattachRef = useRef(reattach);
  const resumeRef = useRef(resume);
  const scrollbackContentRef = useRef(scrollbackContent);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    exitedRef.current = false;
    initTerminalDispatch();

    const instance = new TerminalInstance(
      terminalId,
      container,
      (data) => {
        if (exitedRef.current) {
          // Any input after exit → close the tab
          onCloseRequestRef.current?.();
          return;
        }
        api.writeToTerminal(terminalId, data);
      },
      (cols, rows) => {
        api.resizeTerminal({ id: terminalId, cols, rows });
      },
    );
    instanceRef.current = instance;
    registerTerminalInstance(terminalId, instance);

    // Wire OSC 7 CWD tracking → update store
    instance.onCwdChange = (newCwd) => {
      updateTabCwdByTerminalId(terminalId, newCwd);
    };

    // Route OSC 9 / OSC 99 through backend AttentionManager so hook-monitored
    // agents never double-notify while plain shells / Pi / hookless tabs pass through.
    instance.onOscNotification = (title, body) => {
      api.terminalOscNotification({
        terminalId,
        workspacePath: workspacePathRef.current ?? cwdRef.current,
        tabKind: tabKindRef.current,
        title,
        body,
      });
    };

    // Restore saved scrollback before PTY starts. A tab reattaching to a
    // terminal that is still running skips this: the backend replays the
    // terminal's real output instead. It is kept for the fallback below.
    const restoreSavedScrollback = () => {
      const savedScrollback = scrollbackContentRef.current;
      if (!savedScrollback) return;
      instance.terminal.write(savedScrollback);
      instance.terminal.write(
        "\r\n\x1b[90m--- previous session restored ---\x1b[0m\r\n\r\n",
      );
      scrollbackContentRef.current = undefined;
    };
    if (!reattachRef.current) restoreSavedScrollback();

    const dims = instance.proposeDimensions();
    const cols = dims?.cols ?? 80;
    const rows = dims?.rows ?? 24;

    // Build the right command based on tab kind via RPC
    let unmounted = false;
    const isReattaching =
      prestartedRef.current || reattachRef.current || isTerminalOutputHeld(terminalId);
    let attachPending = isReattaching;
    let deferredExitCode: number | null = null;

    const emitExitOnce = (exitCode: number) => {
      if (exitedRef.current) return;
      exitedRef.current = true;
      instance.terminal.writeln(
        `\r\n\x1b[33m[Process exited with code ${exitCode}. Press any key to close.]\x1b[0m`,
      );
      onExitRef.current?.(exitCode);
    };

    const attachToPrestartedTerminal = async () => {
      attachPending = true;
      holdTerminalOutput(terminalId);
      try {
        const res = await api.attachTerminal({
          id: terminalId,
          cols,
          rows,
          kind: tabKindRef.current,
          workspacePath: workspacePathRef.current ?? cwdRef.current,
          cwd: cwdRef.current,
        });
        if (unmounted) return;
        if (!res.success && reattachRef.current) {
          // The terminal ended between launch and attach. Restore the tab
          // the way a tab with no live terminal is restored.
          reattachRef.current = false;
          attachPending = false;
          cancelTerminalOutputHold(terminalId);
          restoreSavedScrollback();
          await createTerminalWithCommand();
          return;
        }
        if (res.success) reattachRef.current = false;
        if (res.success) {
          if (res.replayBase64) {
            const bytes = Uint8Array.from(atob(res.replayBase64), (c) => c.charCodeAt(0));
            instance.writeBytes(bytes);
          }
          releaseTerminalOutput(terminalId, res.seq ?? 0);
          attachPending = false;
          if (res.exited) {
            emitExitOnce(res.exitCode ?? deferredExitCode ?? -1);
          } else if (deferredExitCode !== null) {
            emitExitOnce(deferredExitCode);
          }
        } else {
          attachPending = false;
          cancelTerminalOutputHold(terminalId);
          instance.terminal.writeln(
            `\x1b[31mFailed to attach to terminal: ${res.error ?? "not running"}\x1b[0m`,
          );
          if (deferredExitCode !== null) {
            emitExitOnce(deferredExitCode);
          }
        }
      } catch (err) {
        if (unmounted) return;
        attachPending = false;
        cancelTerminalOutputHold(terminalId);
        console.error(`Failed to attach terminal ${terminalId}:`, err);
        if (deferredExitCode !== null) {
          emitExitOnce(deferredExitCode);
        }
      }
    };

    const createTerminalWithCommand = async () => {
      let command: string[];
      // Consume pending HTTP data (prompt + planMode) early so we can
      // pass planMode into the Claude command before the terminal starts.
      let pendingPrompt: string | null = null;
      let pendingPlanMode: boolean | null = null;
      if (tabKindRef.current === PaneTabKind.Claude) {
        try {
          const pending = await api.consumePendingPrompt(cwdRef.current);
          pendingPrompt = pending.prompt;
          pendingPlanMode = pending.planMode;
        } catch {
          // Non-critical — ignore if RPC fails
        }
      }

      if (initialCommandRef.current) {
        // Pre-built command (e.g. from EditorPane)
        command = initialCommandRef.current;
      } else if (tabKindRef.current === PaneTabKind.Claude) {
        try {
          const workspacePath = cwdRef.current;
          const workspaceName = workspacePath.split("/").pop() ?? "default";
          // Each tool defaults to enabled when the config field is undefined,
          // so an older config file (pre-markdown/mermaid toggles) keeps
          // working unchanged. --mcp-config is only passed to claude when at
          // least one tool is enabled; otherwise there's nothing to serve.
          const mcpEnabled = isMcpEnabled(useStore.getState().config?.mcpTools);
          const result = await api.buildClaudeCommand({
            workspacePath,
            resume: resumeRef.current || !!sessionIdRef.current,
            sessionId: sessionIdRef.current,
            withHooks: true,
            withMcp: mcpEnabled,
            terminalId,
            workspaceName,
            planMode: pendingPlanMode ?? undefined,
          });
          command = result.command;
        } catch (e) {
          console.error("Failed to build Claude command:", e);
          command = ["/bin/zsh", "-lic", "exec claude"];
        }
      } else if (tabKindRef.current === PaneTabKind.Pi) {
        try {
          const result = await api.buildPiCommand({
            workspacePath: cwdRef.current,
            sessionPath: sessionIdRef.current,
            resume: resumeRef.current,
          });
          command = result.command;
        } catch (e) {
          console.error("Failed to build Pi command:", e);
          command = ["/bin/zsh", "-lic", "exec pi"];
        }
      } else if (tabKindRef.current === PaneTabKind.Codex) {
        try {
          // Same toggle logic as Claude: only inject the MCP server when at
          // least one of its tools is enabled.
          const mcpEnabled = isMcpEnabled(useStore.getState().config?.mcpTools);
          const result = await api.buildCodexCommand({
            workspacePath: cwdRef.current,
            sessionId: sessionIdRef.current,
            resume: resumeRef.current,
            withHooks: true,
            withMcp: mcpEnabled,
            terminalId,
          });
          command = result.command;
        } catch (e) {
          console.error("Failed to build Codex command:", e);
          command = ["/bin/zsh", "-lic", "exec codex"];
        }
      } else if (tabKindRef.current === PaneTabKind.Antigravity) {
        try {
          const mcpEnabled = isMcpEnabled(useStore.getState().config?.mcpTools);
          const result = await api.buildAntigravityCommand({
            workspacePath: cwdRef.current,
            sessionId: sessionIdRef.current,
            resume: resumeRef.current,
            withHooks: true,
            withMcp: mcpEnabled,
            terminalId,
          });
          command = result.command;
        } catch (e) {
          console.error("Failed to build Antigravity command:", e);
          command = ["/bin/zsh", "-lic", "exec agy"];
        }
      } else {
        try {
          const result = await api.buildShellCommand({
            workspacePath: cwdRef.current,
          });
          command = result.command;
        } catch {
          command = ["/bin/zsh", "-l"];
        }
      }

      const createResult = await api.createTerminal({
        id: terminalId,
        command,
        cwd: cwdRef.current,
        workspacePath: workspacePathRef.current ?? cwdRef.current,
        kind: tabKindRef.current,
        cols,
        rows,
      });
      if (unmounted) return;

      if (!createResult.success) {
        if (createResult.error?.includes("already exists")) {
          // Terminal was moved between panes — PTY is still alive.
          // Attach to resize, replay buffered output, and flush any held frames.
          await attachToPrestartedTerminal();
          return;
        }
        cancelTerminalOutputHold(terminalId);
        console.error(
          `Failed to create terminal ${terminalId}:`,
          createResult.error,
        );
        instance.terminal.writeln(
          `\x1b[31mFailed to create terminal: ${createResult.error}\x1b[0m`,
        );
        return;
      }

      // Flush pending input queued by "Ask Claude about selection".
      // Delay lets the CLI process start and be ready for input.
      const pendingInput = consumePendingInput(terminalId);
      if (pendingInput) {
        setTimeout(() => {
          api.writeToTerminal(terminalId, pendingInput);
        }, 2000);
      }

      // Send the pending prompt from the HTTP remote control server.
      // Needs a longer delay since Claude Code takes several seconds to start.
      if (pendingPrompt) {
        setTimeout(() => {
          api.writeToTerminal(terminalId, pendingPrompt + "\r");
        }, 5000);
      }
    };

    instance.terminal.onTitleChange((title) => {
      updateTabLabelByTerminalId(terminalId, title);
    });

    instance.progressAddon.onChange(({ state, value }) => {
      updateTabProgressByTerminalId(terminalId, state, value);
    });

    registerTerminal(
      terminalId,
      (data) => {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        instance.writeBytes(bytes);
      },
      (exitCode) => {
        if (attachPending) {
          // Wait until attach replay finishes so the exit banner renders after
          // replayed output and never fires twice.
          deferredExitCode = exitCode;
          return;
        }
        emitExitOnce(exitCode);
      },
    );

    if (isReattaching) {
      attachToPrestartedTerminal();
    } else {
      createTerminalWithCommand();
    }

    return () => {
      unmounted = true;
      // Only kill the PTY if the tab was actually closed, not moved to another
      // pane. The move action sets an explicit flag before committing the tree
      // change; checking a flag (rather than scanning the Zustand tree) avoids
      // a TOCTOU race when unmount runs in the same event batch as the store
      // update and would otherwise see the stale pre-move tree.
      const isMoving = consumeTerminalMoving(terminalId);

      unregisterTerminal(terminalId);
      if (isMoving) {
        // Hold incoming frames while the tab unmounts and remounts in its new
        // pane so nothing is dropped or advances the watermark prematurely.
        holdTerminalOutput(terminalId);
      } else {
        clearTerminalOutputState(terminalId);
      }
      unregisterTerminalInstance(terminalId);
      instance.dispose();

      if (isMoving) return;

      useStore.getState().clearAgentInboxState(terminalId);
      api.killTerminal({ id: terminalId });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId]);

  const isAgentTab =
    tabKind === PaneTabKind.Claude ||
    tabKind === PaneTabKind.Codex ||
    tabKind === PaneTabKind.Pi ||
    tabKind === PaneTabKind.Antigravity;

  const pendingInbox = useStore((s) =>
    isAgentTab ? s.agentInboxByTerminalId[terminalId] : undefined,
  );

  // Hydrate any pending deferred replies that arrived before this pane mounted.
  useEffect(() => {
    if (!isAgentTab) return;
    let cancelled = false;
    api.getAgentPendingMessages({ terminalId })
      .then((state) => {
        if (!cancelled && state) {
          useStore.getState().setAgentInboxState(state);
        }
      })
      .catch(() => {
        // Non-critical — live pushes via agentInboxChanged will update the store.
      });
    return () => {
      cancelled = true;
    };
  }, [isAgentTab, terminalId]);

  const [searchVisible, setSearchVisible] = useState(false);

  useEffect(() => {
    instanceRef.current?.setWebglEnabled(isVisible);
  }, [isVisible]);

  useEffect(() => {
    if (isFocused && isVisible && !searchVisible) {
      instanceRef.current?.focus();
    } else if (!isFocused || !isVisible) {
      instanceRef.current?.blur();
    }
  }, [isFocused, isVisible, searchVisible]);

  // Re-focus terminal when the window regains focus (e.g. after Cmd+Tab away and back).
  useEffect(() => {
    if (!isFocused || !isVisible) return;

    const handleWindowFocus = () => {
      if (!searchVisible) {
        instanceRef.current?.focus();
      }
    };

    window.addEventListener("focus", handleWindowFocus);
    return () => window.removeEventListener("focus", handleWindowFocus);
  }, [isFocused, isVisible, searchVisible]);

  // Cmd+F to open terminal search
  useEffect(() => {
    if (!isFocused || !isVisible) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "f") {
        e.preventDefault();
        setSearchVisible(true);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isFocused, isVisible]);

  const handleSearchClose = useCallback(() => {
    setSearchVisible(false);
  }, []);

  // Accept file drops from the sidebar's file tree: insert the shell-quoted
  // absolute path at the PTY's current cursor. Uses the plain-text type
  // (set by FileTreeView's drag handler) so we don't reach across into
  // sidebar-specific MIME code from here.
  const handleTerminalDragOver = useCallback((e: React.DragEvent) => {
    if (!useStore.getState().isFileTreeDragActive) return;
    if (!e.dataTransfer.types.includes("text/plain")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const handleTerminalDrop = useCallback((e: React.DragEvent) => {
    if (!useStore.getState().isFileTreeDragActive) return;
    const path = e.dataTransfer.getData("text/plain");
    if (!path) return;
    e.preventDefault();
    useStore.getState().setFileTreeDragActive(false);
    // Shell-safe single-quoted path: close-quote, escaped-quote, reopen.
    const quoted = `'${path.replace(/'/g, "'\\''")}' `;
    api.writeToTerminal(terminalId, quoted);
  }, [terminalId]);

  const handleFocusTerminal = useCallback(() => {
    instanceRef.current?.focus();
  }, []);

  return (
    <div
      className="relative h-full w-full"
      onDragOver={handleTerminalDragOver}
      onDrop={handleTerminalDrop}
    >
      {searchVisible && instanceRef.current && (
        <TerminalSearchBar
          instance={instanceRef.current}
          onClose={handleSearchClose}
        />
      )}
      {pendingInbox && pendingInbox.pendingCount > 0 && (
        <AgentInboxBanner
          inboxState={pendingInbox}
          offsetForSearchBar={searchVisible}
          onFocusTerminal={handleFocusTerminal}
        />
      )}
      <div
        ref={containerRef}
        className="h-full w-full"
      />
    </div>
  );
}
