import { useCallback, useEffect, useState } from "react";
import type { AgentInboxState } from "../../../../shared/ipc-types";
import { api } from "../../state/rpc-client";
import {
  formatMessagePreview,
  formatPendingHeadline,
  formatPendingReasonHint,
  formatSenderLabel,
  formatShortTime,
} from "./agent-inbox-helpers";

interface AgentInboxBannerProps {
  inboxState: AgentInboxState;
  /** Shift downward when the terminal search bar is open so the two overlays never collide. */
  offsetForSearchBar?: boolean;
  onFocusTerminal?: () => void;
}

export function AgentInboxBanner({
  inboxState,
  offsetForSearchBar = false,
  onFocusTerminal,
}: AgentInboxBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const hasQueued = inboxState.messages.some((m) => m.status === "queued");

  useEffect(() => {
    if (inboxState.pendingCount <= 0) {
      setExpanded(false);
    }
  }, [inboxState.pendingCount]);

  useEffect(() => {
    if (!copiedId) return;
    const timer = setTimeout(() => setCopiedId(null), 1500);
    return () => clearTimeout(timer);
  }, [copiedId]);

  const handleDeliverAll = useCallback(async () => {
    if (busyId) return;
    setBusyId("__all__");
    try {
      await api.deliverAgentPendingMessages({ terminalId: inboxState.terminalId });
      onFocusTerminal?.();
    } catch (err) {
      console.error("[AgentInboxBanner] deliver all failed:", err);
    } finally {
      setBusyId(null);
    }
  }, [busyId, inboxState.terminalId, onFocusTerminal]);

  const handleDeliverOne = useCallback(async (messageId: string) => {
    if (busyId) return;
    setBusyId(messageId);
    try {
      await api.deliverAgentPendingMessages({
        terminalId: inboxState.terminalId,
        messageId,
      });
      onFocusTerminal?.();
    } catch (err) {
      console.error("[AgentInboxBanner] deliver message failed:", err);
    } finally {
      setBusyId(null);
    }
  }, [busyId, inboxState.terminalId, onFocusTerminal]);

  const handleDismissAll = useCallback(async () => {
    if (busyId) return;
    setBusyId("__dismiss_all__");
    try {
      await api.dismissAgentPendingMessages({ terminalId: inboxState.terminalId });
      onFocusTerminal?.();
    } catch (err) {
      console.error("[AgentInboxBanner] dismiss all failed:", err);
    } finally {
      setBusyId(null);
    }
  }, [busyId, inboxState.terminalId, onFocusTerminal]);

  const handleDismissOne = useCallback(async (messageId: string) => {
    if (busyId) return;
    setBusyId(messageId);
    try {
      await api.dismissAgentPendingMessages({
        terminalId: inboxState.terminalId,
        messageId,
      });
      onFocusTerminal?.();
    } catch (err) {
      console.error("[AgentInboxBanner] dismiss message failed:", err);
    } finally {
      setBusyId(null);
    }
  }, [busyId, inboxState.terminalId, onFocusTerminal]);

  const handleCopy = useCallback((messageId: string, text: string) => {
    api.clipboardWrite(text);
    setCopiedId(messageId);
  }, []);

  if (inboxState.pendingCount <= 0) return null;

  const headline = formatPendingHeadline(inboxState);
  const reasonHint = formatPendingReasonHint(inboxState.reason);
  const latestPreview =
    !expanded && inboxState.messages.length === 1
      ? formatMessagePreview(inboxState.messages[0]!.text, 72)
      : null;

  return (
    <div
      className="absolute right-4 z-10 flex flex-col items-end gap-1.5"
      style={{
        top: offsetForSearchBar ? 44 : 8,
        maxWidth: "min(480px, calc(100% - 32px))",
      }}
    >
      {/* Compact floating pill */}
      <div
        className="flex items-center gap-2 rounded-md px-2.5 py-1.5 shadow-lg"
        style={{
          background: "var(--ctp-mantle)",
          border: "1px solid var(--ctp-surface1)",
          color: "var(--ctp-text)",
        }}
      >
        <span
          className="inline-block h-2 w-2 shrink-0 rounded-full"
          style={{
            background: inboxState.reason === "typing" ? "var(--ctp-yellow)" : "var(--ctp-blue)",
          }}
        />
        <div className="min-w-0 flex flex-col">
          <div className="flex items-center gap-1.5 text-[11px] font-medium leading-tight">
            <span className="truncate">{headline}</span>
            <span
              className="shrink-0 text-[10px] font-normal"
              style={{ color: "var(--ctp-subtext0)" }}
            >
              · {reasonHint}
            </span>
          </div>
          {latestPreview && (
            <span
              className="truncate text-[10px] leading-snug"
              style={{ color: "var(--ctp-overlay1)", maxWidth: 320 }}
            >
              {latestPreview}
            </span>
          )}
        </div>

        <div className="ml-1 flex shrink-0 items-center gap-1">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setExpanded((v) => !v)}
            className="rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:brightness-110"
            style={{
              background: expanded ? "var(--ctp-surface1)" : "var(--ctp-surface0)",
              color: "var(--ctp-text)",
            }}
            title={expanded ? "Hide pending messages" : "View pending messages"}
          >
            {expanded ? "Hide" : "View"}
          </button>

          {hasQueued && (
            <button
              type="button"
              disabled={busyId !== null}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleDeliverAll}
              className="rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:brightness-110 disabled:opacity-50"
              style={{
                background: "var(--ctp-blue)",
                color: "var(--ctp-crust)",
              }}
              title="Send queued messages to this agent right now"
            >
              {busyId === "__all__" ? "Sending…" : "Deliver now"}
            </button>
          )}

          {hasQueued && (
            <button
              type="button"
              disabled={busyId !== null}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleDismissAll}
              className="rounded px-1 py-0.5 text-[11px] leading-none transition-colors hover:brightness-125 disabled:opacity-50"
              style={{ color: "var(--ctp-overlay1)" }}
              title="Dismiss queued delivery (messages remain readable in inbox history)"
              aria-label="Dismiss queued messages"
            >
              ×
            </button>
          )}
        </div>
      </div>

      {/* Expanded verbatim message drawer */}
      {expanded && (
        <div
          className="w-full overflow-y-auto rounded-md p-2 shadow-xl"
          style={{
            background: "var(--ctp-mantle)",
            border: "1px solid var(--ctp-surface1)",
            maxHeight: 280,
          }}
        >
          <div className="flex flex-col gap-2">
            {inboxState.messages.map((msg) => {
              const isQueued = msg.status === "queued";
              const isBusy = busyId === msg.id || busyId === "__all__" || busyId === "__dismiss_all__";
              const time = formatShortTime(msg.receivedAt);

              return (
                <div
                  key={msg.id}
                  className="rounded p-2"
                  style={{
                    background: "var(--ctp-base)",
                    border: "1px solid var(--ctp-surface0)",
                  }}
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 text-[10px]">
                      <span
                        className="truncate font-semibold"
                        style={{ color: "var(--ctp-blue)" }}
                      >
                        {formatSenderLabel(msg)}
                      </span>
                      {time && (
                        <span style={{ color: "var(--ctp-overlay0)" }}>
                          {time}
                        </span>
                      )}
                      {msg.status === "held" && (
                        <span
                          className="rounded px-1 py-px text-[9px]"
                          style={{
                            background: "var(--ctp-surface0)",
                            color: "var(--ctp-subtext0)",
                          }}
                        >
                          held
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => handleCopy(msg.id, msg.text)}
                        className="rounded px-1.5 py-0.5 text-[10px] transition-colors hover:brightness-110"
                        style={{
                          background: "var(--ctp-surface0)",
                          color: copiedId === msg.id ? "var(--ctp-green)" : "var(--ctp-subtext1)",
                        }}
                        title="Copy verbatim message text"
                      >
                        {copiedId === msg.id ? "Copied" : "Copy"}
                      </button>

                      {isQueued && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleDeliverOne(msg.id)}
                          className="rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:brightness-110 disabled:opacity-50"
                          style={{
                            background: "var(--ctp-blue)",
                            color: "var(--ctp-crust)",
                          }}
                          title="Deliver only this message now"
                        >
                          Deliver
                        </button>
                      )}

                      {isQueued && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleDismissOne(msg.id)}
                          className="rounded px-1 py-0.5 text-[10px] transition-colors hover:brightness-125 disabled:opacity-50"
                          style={{ color: "var(--ctp-overlay1)" }}
                          title="Dismiss this queued message"
                          aria-label="Dismiss message"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>

                  <pre
                    className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed select-text"
                    style={{ color: "var(--ctp-text)" }}
                  >
                    {msg.text}
                  </pre>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
