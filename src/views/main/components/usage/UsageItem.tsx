import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useMemo,
} from "react";
import { api } from "../../state/rpc-client";
import { useStore } from "../../state/store";
import type { UsageTokens, UsageResponse } from "../../../../shared/ipc-types";
import {
  projectSlug,
  formatTokensCompact,
  formatTokensExact,
  formatCost,
  computeCacheHitRate,
  sortAgentBreakdowns,
  workspaceDisplayName,
  type AgentUsageRow,
} from "./usage-format";
import { FOOTER_POPOVER_OPEN_EVENT } from "./subscription-helpers";

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const HOVER_CLOSE_DELAY_MS = 120;

interface MetricColumn {
  key: string;
  label: string;
  title?: string;
  cellPadding: string;
  agentColor: string;
  totalColor: string;
  format: (data: UsageTokens) => string;
}

const METRIC_COLUMNS: readonly MetricColumn[] = [
  {
    key: "input",
    label: "Input",
    cellPadding: "px-2.5",
    agentColor: "var(--ctp-subtext0)",
    totalColor: "var(--ctp-text)",
    format: (d) => formatTokensExact(d.inputTokens),
  },
  {
    key: "output",
    label: "Output",
    cellPadding: "px-2.5",
    agentColor: "var(--ctp-subtext0)",
    totalColor: "var(--ctp-text)",
    format: (d) => formatTokensExact(d.outputTokens),
  },
  {
    key: "cacheCreate",
    label: "Cache Create",
    cellPadding: "px-2.5",
    agentColor: "var(--ctp-subtext0)",
    totalColor: "var(--ctp-text)",
    format: (d) => formatTokensExact(d.cacheCreationTokens),
  },
  {
    key: "cacheRead",
    label: "Cache Read",
    cellPadding: "px-2.5",
    agentColor: "var(--ctp-subtext0)",
    totalColor: "var(--ctp-text)",
    format: (d) => formatTokensExact(d.cacheReadTokens),
  },
  {
    key: "total",
    label: "Total Tokens",
    title: "Total tokens reported by ccusage (may include reasoning/thinking tokens)",
    cellPadding: "px-2.5",
    agentColor: "var(--ctp-subtext1)",
    totalColor: "var(--ctp-text)",
    format: (d) => formatTokensExact(d.totalTokens),
  },
  {
    key: "cost",
    label: "Cost",
    cellPadding: "pl-2.5 pr-3",
    agentColor: "var(--ctp-subtext1)",
    totalColor: "var(--ctp-green)",
    format: (d) => formatCost(d.totalCost),
  },
];

function relativeTime(from: number): string {
  const seconds = Math.floor((Date.now() - from) / 1000);
  if (seconds < 60) return "Updated just now";
  if (seconds < 3600) return `Updated ${Math.floor(seconds / 60)}m ago`;
  return `Updated ${Math.floor(seconds / 3600)}h ago`;
}

function StaleBadge() {
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] font-medium"
      style={{ color: "var(--ctp-subtext0)" }}
    >
      <span
        className="inline-block w-1.5 h-1.5 rounded-full"
        style={{ backgroundColor: "var(--ctp-yellow)" }}
        aria-hidden="true"
      />
      <span>stale</span>
    </span>
  );
}

function UsagePill({
  pillRef,
  label,
  data,
  isOpen,
  popupId,
  onOpen,
  onScheduleClose,
}: {
  pillRef: React.RefObject<HTMLDivElement | null>;
  label: string;
  data: UsageTokens;
  isOpen: boolean;
  popupId: string;
  onOpen: () => void;
  onScheduleClose: () => void;
}) {
  return (
    <div
      ref={pillRef}
      tabIndex={0}
      aria-haspopup="true"
      aria-expanded={isOpen}
      aria-describedby={isOpen ? popupId : undefined}
      onMouseEnter={onOpen}
      onMouseLeave={onScheduleClose}
      onFocus={onOpen}
      onBlur={onScheduleClose}
      className="flex items-center gap-3 px-3 py-1 rounded-md transition-colors cursor-default"
      style={{
        backgroundColor: isOpen ? "var(--ctp-surface1)" : "var(--ctp-surface0)",
      }}
    >
      <span className="text-[10px] font-semibold" style={{ color: "var(--ctp-subtext0)" }}>
        {label}
      </span>
      <span className="flex items-center gap-2 text-[11px]" style={{ color: "var(--ctp-text)" }}>
        <span>↓{formatTokensCompact(data.inputTokens)}</span>
        <span>↑{formatTokensCompact(data.outputTokens)}</span>
        <span>⟳{formatTokensCompact(data.cacheReadTokens)}</span>
      </span>
      <span className="text-[11px] font-medium" style={{ color: "var(--ctp-green)" }}>
        {formatCost(data.totalCost)}
      </span>
    </div>
  );
}

interface UsagePopoverProps {
  id: string;
  anchorRef: React.RefObject<HTMLDivElement | null>;
  title: string;
  subtitle?: string;
  totals: UsageTokens;
  agentRows?: AgentUsageRow[];
  isStale?: boolean;
  /** Changing value (e.g. sibling pill visibility) that may shift anchor position. */
  layoutKey: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}

/**
 * Floating usage detail popup anchored above a footer pill.
 *
 * Uses `position: fixed` with an opaque `var(--ctp-base)` background so
 * `auto-mask.ts` punches a mask hole over any `<electrobun-webview>` browser
 * pane behind it. Pointer events remain enabled so the user can hover into the
 * popup to scroll or copy values; `auto-mask.ts` temporarily enables webview
 * passthrough while the popup is mounted and restores it on close.
 */
function UsagePopover({
  id,
  anchorRef,
  title,
  subtitle,
  totals,
  agentRows,
  isStale,
  layoutKey,
  onMouseEnter,
  onMouseLeave,
}: UsagePopoverProps) {
  const popupRef = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<{
    left: number;
    bottom: number;
    maxTableHeight: number;
  } | null>(null);

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    const popup = popupRef.current;
    if (!anchor || !popup) return;
    const anchorRect = anchor.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    const margin = 8;
    const idealLeft = anchorRect.right - popupRect.width;
    const maxLeft = Math.max(margin, window.innerWidth - popupRect.width - margin);
    const left = Math.max(margin, Math.min(idealLeft, maxLeft));
    const bottom = window.innerHeight - anchorRect.top + 6;
    // Keep the scrollable table within the available space above the anchor pill.
    const maxTableHeight = Math.max(120, Math.min(360, Math.floor(anchorRect.top - 56)));
    setGeometry({ left, bottom, maxTableHeight });
  }, [anchorRef]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, agentRows, totals, layoutKey]);

  useEffect(() => {
    window.addEventListener("resize", updatePosition);
    const anchor = anchorRef.current;
    const ro =
      anchor && typeof ResizeObserver === "function"
        ? new ResizeObserver(updatePosition)
        : null;
    if (anchor) ro?.observe(anchor);
    return () => {
      window.removeEventListener("resize", updatePosition);
      ro?.disconnect();
    };
  }, [anchorRef, updatePosition]);

  const showAgentColumn = agentRows !== undefined;
  const hasBreakdownRows = Boolean(showAgentColumn && agentRows && agentRows.length > 0);
  const totalCellTopBorder = hasBreakdownRows
    ? "2px solid var(--ctp-surface2)"
    : undefined;
  const totalRowBg = showAgentColumn ? "var(--ctp-surface0)" : undefined;
  const hitRate = computeCacheHitRate(totals);

  return (
    <div
      id={id}
      ref={popupRef}
      role="region"
      aria-label={title}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className="fixed z-50 rounded-lg shadow-2xl"
      style={{
        left: geometry?.left ?? 8,
        bottom: geometry?.bottom ?? 36,
        opacity: geometry ? 1 : 0,
        backgroundColor: "var(--ctp-base)",
        border: "1px solid var(--ctp-surface1)",
        maxWidth: "calc(100vw - 16px)",
        overflow: "hidden",
        userSelect: "text",
      }}
    >
      {/* Header */}
      <div
        className="px-3 py-2 flex items-center justify-between gap-4"
        style={{
          backgroundColor: "var(--ctp-mantle)",
          borderBottom: "1px solid var(--ctp-surface0)",
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="text-[11px] font-semibold truncate"
            style={{ color: "var(--ctp-text)" }}
          >
            {title}
          </span>
          {subtitle && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded flex-shrink-0"
              style={{
                backgroundColor: "var(--ctp-surface0)",
                color: "var(--ctp-subtext0)",
              }}
            >
              {subtitle}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2.5 flex-shrink-0">
          {hitRate !== null && (
            <span
              className="text-[11px] font-mono font-medium tabular-nums"
              style={{ color: "var(--ctp-teal)" }}
            >
              {hitRate.toFixed(1)}% cache hit
            </span>
          )}
          {isStale && <StaleBadge />}
        </div>
      </div>

      {/* Breakdown table */}
      <div
        className="overflow-x-auto overflow-y-auto"
        style={{ maxHeight: geometry?.maxTableHeight ?? 360 }}
      >
        <table className="w-full border-collapse text-[11px]">
          <thead>
            <tr
              style={{
                borderBottom: "1px solid var(--ctp-surface0)",
                color: "var(--ctp-overlay2)",
              }}
            >
              {showAgentColumn && (
                <th className="text-left font-medium text-[10px] px-3 py-1.5 whitespace-nowrap">
                  Agent
                </th>
              )}
              {METRIC_COLUMNS.map((col) => (
                <th
                  key={col.key}
                  title={col.title}
                  className={`text-right font-medium text-[10px] ${col.cellPadding} py-1.5 whitespace-nowrap`}
                >
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>

          {hasBreakdownRows && agentRows && (
            <tbody>
              {agentRows.map((row, index) => (
                <tr
                  key={row.agent}
                  style={{
                    borderBottom:
                      index < agentRows.length - 1
                        ? "1px solid var(--ctp-surface0)"
                        : undefined,
                  }}
                >
                  <td
                    className="px-3 py-1.5 font-medium whitespace-nowrap"
                    style={{ color: "var(--ctp-subtext1)" }}
                  >
                    {row.label}
                  </td>
                  {METRIC_COLUMNS.map((col) => (
                    <td
                      key={col.key}
                      className={`${col.cellPadding} py-1.5 text-right font-mono tabular-nums whitespace-nowrap`}
                      style={{ color: col.agentColor }}
                    >
                      {col.format(row.usage)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          )}

          <tfoot>
            <tr style={{ backgroundColor: totalRowBg }}>
              {showAgentColumn && (
                <td
                  className="px-3 py-2 font-semibold whitespace-nowrap"
                  style={{
                    color: "var(--ctp-text)",
                    borderTop: totalCellTopBorder,
                  }}
                >
                  Total
                </td>
              )}
              {METRIC_COLUMNS.map((col) => (
                <td
                  key={col.key}
                  className={`${col.cellPadding} py-2 text-right font-mono tabular-nums whitespace-nowrap`}
                  style={{
                    color: col.totalColor,
                    borderTop: totalCellTopBorder,
                  }}
                >
                  {col.format(totals)}
                </td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

/**
 * Token usage display for the Footer. Polls for usage data and renders the
 * "stale/updated" timestamp on the left and TODAY/PROJECT pills on the right.
 * Hovering or focusing either pill shows a detailed cache & token utilization popup.
 */
export function UsageItem({ beforePills }: { beforePills?: React.ReactNode } = {}) {
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [, setTick] = useState(0); // force re-render for relative time
  const [activePill, setActivePill] = useState<"today" | "project" | null>(null);

  const todayPillRef = useRef<HTMLDivElement>(null);
  const projectPillRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selectedWorkspacePath = useStore((s) => s.selectedWorkspacePath);

  const fetchUsage = useCallback(async () => {
    try {
      const data = await api.getUsageData();
      setUsage(data);
      setLastUpdated(Date.now());
    } catch {
      // RPC transport error — keep showing existing data
    }
  }, []);

  useEffect(() => {
    fetchUsage();

    // Retry quickly at first (data may still be loading in background)
    const quickRetry = setInterval(fetchUsage, 3_000);
    let longInterval: ReturnType<typeof setInterval> | null = null;

    // After 15s, switch to standard 5-minute polling
    const slowDown = setTimeout(() => {
      clearInterval(quickRetry);
      longInterval = setInterval(fetchUsage, REFRESH_INTERVAL_MS);
    }, 15_000);

    return () => {
      clearInterval(quickRetry);
      clearTimeout(slowDown);
      if (longInterval) clearInterval(longInterval);
    };
  }, [fetchUsage]);

  // Update relative time display every 30s
  useEffect(() => {
    const interval = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(interval);
  }, []);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openPill = useCallback(
    (pill: "today" | "project") => {
      cancelClose();
      setActivePill(pill);
      window.dispatchEvent(
        new CustomEvent(FOOTER_POPOVER_OPEN_EVENT, { detail: { source: "usage" } }),
      );
    },
    [cancelClose],
  );

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setActivePill(null);
    }, HOVER_CLOSE_DELAY_MS);
  }, [cancelClose]);

  const closeImmediately = useCallback(() => {
    cancelClose();
    setActivePill(null);
  }, [cancelClose]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  // Dismiss popup on window blur, Escape, or another footer popover opening
  useEffect(() => {
    if (!activePill) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeImmediately();
    };
    const onOtherPopoverOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ source?: string }>).detail;
      if (detail?.source !== "usage") closeImmediately();
    };
    window.addEventListener("blur", closeImmediately);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(FOOTER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
    return () => {
      window.removeEventListener("blur", closeImmediately);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(FOOTER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
    };
  }, [activePill, closeImmediately]);

  const projectData = selectedWorkspacePath
    ? usage?.projectBreakdowns[projectSlug(selectedWorkspacePath)]
    : undefined;

  // Clear activePill if its backing pill unmounts (e.g., workspace switch removes PROJECT pill).
  useEffect(() => {
    if (
      (activePill === "today" && !usage?.dailyTotals) ||
      (activePill === "project" && !projectData)
    ) {
      closeImmediately();
    }
  }, [activePill, usage?.dailyTotals, projectData, closeImmediately]);

  const agentRows = useMemo(
    () => sortAgentBreakdowns(usage?.agentBreakdowns),
    [usage?.agentBreakdowns],
  );

  const layoutKey = `${Boolean(projectData)}:${selectedWorkspacePath ?? ""}`;

  return (
    <>
      {/* Timestamp */}
      <div
        className="flex items-center gap-1.5 text-[10px]"
        style={{ color: "var(--ctp-overlay1)" }}
      >
        {usage?.isStale && <StaleBadge />}
        <span>{lastUpdated ? relativeTime(lastUpdated) : "Loading..."}</span>
      </div>

      <div className="flex-1" />

      {beforePills}

      {/* TODAY pill */}
      {usage?.dailyTotals && (
        <UsagePill
          pillRef={todayPillRef}
          label="TODAY"
          data={usage.dailyTotals}
          isOpen={activePill === "today"}
          popupId="usage-popover-today"
          onOpen={() => openPill("today")}
          onScheduleClose={scheduleClose}
        />
      )}

      {/* PROJECT pill */}
      {projectData && (
        <UsagePill
          pillRef={projectPillRef}
          label="PROJECT"
          data={projectData}
          isOpen={activePill === "project"}
          popupId="usage-popover-project"
          onOpen={() => openPill("project")}
          onScheduleClose={scheduleClose}
        />
      )}

      {/* TODAY hover/focus popup */}
      {activePill === "today" && usage?.dailyTotals && (
        <UsagePopover
          id="usage-popover-today"
          anchorRef={todayPillRef}
          title="Today's Usage"
          subtitle={agentRows.length > 1 ? `${agentRows.length} agents` : undefined}
          totals={usage.dailyTotals}
          agentRows={agentRows}
          isStale={usage.isStale}
          layoutKey={layoutKey}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        />
      )}

      {/* PROJECT hover/focus popup */}
      {activePill === "project" && projectData && (
        <UsagePopover
          id="usage-popover-project"
          anchorRef={projectPillRef}
          title={
            selectedWorkspacePath
              ? `Project · ${workspaceDisplayName(selectedWorkspacePath)}`
              : "Project Usage"
          }
          subtitle="Claude"
          totals={projectData}
          isStale={usage?.isStale}
          layoutKey={layoutKey}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        />
      )}
    </>
  );
}
