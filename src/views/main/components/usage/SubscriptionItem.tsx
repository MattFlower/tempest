// ============================================================
// SubscriptionItem — footer status item for Claude, Codex, and
// Antigravity subscription quotas.
//
// Shows compact inline % used pills for available providers in
// the footer bar; clicking opens a popover listing all three
// providers with their rolling windows (5h / Weekly / model
// buckets), reset countdowns, plan tiers, errors, and a manual
// Refresh button.
// ============================================================

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../../state/rpc-client";
import { useStore } from "../../state/store";
import type {
  SubscriptionQuota,
  SubscriptionUsageResponse,
  SubscriptionWindow,
} from "../../../../shared/ipc-types";
import {
  FOOTER_POPOVER_OPEN_EVENT,
  createSubscriptionPoller,
  formatRelativeAge,
  formatResetCountdown,
  usagePercentColor,
  type SubscriptionPoller,
} from "./subscription-helpers";

function formatRelativeUpdated(from: number | null, now: number): string {
  if (from === null) return "Not yet updated";
  return `Updated ${formatRelativeAge(from, now)}`;
}

function headlineWindow(quota: SubscriptionQuota): SubscriptionWindow | undefined {
  if (quota.windows.length === 0) return undefined;
  if (quota.primaryWindowId) {
    const match = quota.windows.find((w) => w.id === quota.primaryWindowId);
    if (match) return match;
  }
  return quota.windows[0];
}

export function SubscriptionItem() {
  const disabled = useStore((s) => s.config?.subscriptionQuotasDisabled ?? false);
  const [data, setData] = useState<SubscriptionUsageResponse | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const buttonRef = useRef<HTMLButtonElement>(null);
  const pollerRef = useRef<SubscriptionPoller | null>(null);
  const mountedRef = useRef(true);

  const fetchSubscriptions = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) setManualRefreshing(true);
    try {
      const res = await api.getSubscriptionUsage(forceRefresh);
      if (!mountedRef.current) return null;
      setData(res);
      setNow(Date.now());
      return res;
    } catch {
      // Keep showing last known snapshot on transient RPC failure
      return null;
    } finally {
      if (forceRefresh && mountedRef.current) setManualRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (disabled) {
      setPopoverOpen(false);
      pollerRef.current?.stop();
      pollerRef.current = null;
      return () => {
        mountedRef.current = false;
      };
    }

    const poller = createSubscriptionPoller({
      fetchUsage: fetchSubscriptions,
      isHidden: () => typeof document !== "undefined" && document.hidden,
    });
    pollerRef.current = poller;
    poller.start();

    const onVisibilityChange = () => poller.handleVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      mountedRef.current = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      poller.stop();
      pollerRef.current = null;
    };
  }, [disabled, fetchSubscriptions]);

  const handleManualRefresh = useCallback(() => {
    if (pollerRef.current) {
      void pollerRef.current.triggerManualRefresh();
    } else {
      void fetchSubscriptions(true);
    }
  }, [fetchSubscriptions]);

  const togglePopover = useCallback(() => {
    setPopoverOpen((open) => {
      const next = !open;
      if (next) {
        window.dispatchEvent(
          new CustomEvent(FOOTER_POPOVER_OPEN_EVENT, { detail: { source: "subscriptions" } }),
        );
      }
      return next;
    });
  }, []);

  // Close if another footer popover (e.g. UsageItem hover popup) opens
  useEffect(() => {
    if (!popoverOpen) return;
    const onOtherPopoverOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ source?: string }>).detail;
      if (detail?.source !== "subscriptions") setPopoverOpen(false);
    };
    window.addEventListener(FOOTER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
    return () => window.removeEventListener(FOOTER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
  }, [popoverOpen]);

  // Keep relative timestamps and reset countdowns fresh while popover is open
  useEffect(() => {
    if (!popoverOpen) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, [popoverOpen]);

  const providers = data?.providers ?? [];
  const visibleProviders = useMemo(
    () =>
      providers
        .filter((p) => p.status === "ok" && p.windows.length > 0)
        .map((p) => ({ quota: p, headline: headlineWindow(p)! })),
    [providers],
  );
  const anyLoading =
    data === null || providers.some((p) => p.status === "loading");
  const anyError = providers.some((p) => p.status === "error");
  const isRefreshing = manualRefreshing || Boolean(data?.isRefreshing);

  const tooltip = useMemo(() => {
    if (visibleProviders.length === 0) {
      return anyLoading
        ? "Loading subscription quotas…"
        : anyError
          ? "Subscriptions — error checking quotas (click to inspect)"
          : "Subscriptions — click to inspect status";
    }
    return visibleProviders
      .map(
        ({ quota, headline }) =>
          `${quota.displayName}: ${headline.usedPercent}% used (${headline.label})${quota.isStale ? " [stale]" : ""}`,
      )
      .join(" · ");
  }, [visibleProviders, anyLoading, anyError]);

  if (disabled) return null;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={togglePopover}
        aria-haspopup="dialog"
        aria-expanded={popoverOpen}
        aria-controls={popoverOpen ? "subscription-popover" : undefined}
        className="flex items-center gap-2 px-2.5 py-1 rounded-md transition-colors cursor-pointer"
        style={{
          backgroundColor: popoverOpen
            ? "rgba(255,255,255,0.1)"
            : "rgba(255,255,255,0.05)",
        }}
        title={tooltip}
      >
        {visibleProviders.length > 0 ? (
          visibleProviders.map(({ quota, headline }, idx) => {
            const color = usagePercentColor(headline.usedPercent);
            return (
              <span
                key={quota.provider}
                className="flex items-center gap-1.5 text-[11px]"
                style={{ opacity: quota.isStale ? 0.7 : 1 }}
              >
                {idx > 0 && (
                  <span
                    className="mr-0.5"
                    style={{ color: "rgba(255,255,255,0.18)" }}
                  >
                    ·
                  </span>
                )}
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full flex-shrink-0"
                  style={{ backgroundColor: color }}
                />
                <span
                  className="text-[10px] font-semibold"
                  style={{ color: "rgba(255,255,255,0.55)" }}
                >
                  {quota.shortName}
                </span>
                <span
                  className="font-medium tabular-nums"
                  style={{ color }}
                >
                  {headline.usedPercent}%
                </span>
                {quota.isStale && (
                  <span
                    className="text-[9px]"
                    style={{ color: "var(--ctp-yellow)" }}
                    aria-label="stale"
                  >
                    ⚠
                  </span>
                )}
              </span>
            );
          })
        ) : (
          <span
            className="flex items-center gap-1 text-[10px] font-semibold"
            style={{ color: "rgba(255,255,255,0.4)" }}
          >
            {anyError && !anyLoading && (
              <span
                className="inline-block w-1.5 h-1.5 rounded-full flex-shrink-0"
                style={{ backgroundColor: "var(--ctp-red)" }}
              />
            )}
            <span>{anyLoading ? "SUBS · …" : "SUBS"}</span>
          </span>
        )}
      </button>

      {popoverOpen && (
        <SubscriptionPopover
          anchorRef={buttonRef}
          providers={providers}
          fetchedAt={data?.fetchedAt ?? null}
          isRefreshing={isRefreshing}
          now={now}
          onRefresh={handleManualRefresh}
          onClose={() => setPopoverOpen(false)}
        />
      )}
    </>
  );
}

// --- Popover ---

const POPOVER_WIDTH = 360;

function SubscriptionPopover({
  anchorRef,
  providers,
  fetchedAt,
  isRefreshing,
  now,
  onRefresh,
  onClose,
}: {
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  providers: SubscriptionQuota[];
  fetchedAt: number | null;
  isRefreshing: boolean;
  now: number;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<{
    right: number;
    bottom: number;
    maxHeight: number;
  } | null>(null);

  const updatePosition = useCallback(() => {
    const button = anchorRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const maxRight = Math.max(8, window.innerWidth - POPOVER_WIDTH - 8);
    const right = Math.min(maxRight, Math.max(8, window.innerWidth - rect.right));
    const bottom = window.innerHeight - rect.top + 6;
    const maxHeight = Math.max(160, Math.min(460, Math.floor(rect.top - 16)));
    setGeometry({ right, bottom, maxHeight });
  }, [anchorRef]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, providers.length]);

  useEffect(() => {
    window.addEventListener("resize", updatePosition);
    const button = anchorRef.current;
    const ro =
      button && typeof ResizeObserver === "function"
        ? new ResizeObserver(updatePosition)
        : null;
    if (button) ro?.observe(button);
    return () => {
      window.removeEventListener("resize", updatePosition);
      ro?.disconnect();
    };
  }, [anchorRef, updatePosition]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      const button = anchorRef.current;
      if (button && (button === target || button.contains(target))) return;
      const popover = popoverRef.current;
      if (popover && popover.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Capture-phase intercept so Escape dismisses the popover without
        // forwarding an Escape keypress into a focused terminal behind it.
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anchorRef, onClose]);

  const staleCount = providers.filter((p) => p.isStale).length;
  const headerSubtitle = isRefreshing
    ? "Refreshing…"
    : staleCount > 0
      ? `${formatRelativeUpdated(fetchedAt, now)} · ${staleCount} stale`
      : formatRelativeUpdated(fetchedAt, now);

  return (
    <div
      id="subscription-popover"
      ref={popoverRef}
      role="dialog"
      aria-label="Subscription quotas"
      className="fixed z-50 rounded-lg shadow-2xl"
      style={{
        right: geometry?.right ?? 8,
        bottom: geometry?.bottom ?? 36,
        opacity: geometry ? 1 : 0,
        backgroundColor: "var(--ctp-base)",
        border: "1px solid var(--ctp-surface1)",
        width: POPOVER_WIDTH,
        maxWidth: "calc(100vw - 16px)",
        maxHeight: geometry?.maxHeight ?? 460,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
      }}
    >
      {/* Header */}
      <div
        className="px-3 py-2 flex items-center justify-between gap-2"
        style={{
          borderBottom: "1px solid var(--ctp-surface0)",
        }}
      >
        <div className="flex flex-col">
          <span
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Subscriptions
          </span>
          <span className="text-[10px]" style={{ color: "var(--ctp-overlay0)" }}>
            {headerSubtitle}
          </span>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isRefreshing}
          className="px-2 py-1 rounded text-[10px] font-medium transition-colors"
          style={{
            backgroundColor: "var(--ctp-surface0)",
            color: isRefreshing ? "var(--ctp-overlay0)" : "var(--ctp-subtext0)",
            cursor: isRefreshing ? "not-allowed" : "pointer",
          }}
          title="Refresh subscription quotas"
        >
          {isRefreshing ? "↻ Refreshing" : "↻ Refresh"}
        </button>
      </div>

      {/* Provider sections */}
      <div className="overflow-y-auto" style={{ flex: 1 }}>
        {providers.length === 0 ? (
          <div
            className="px-3 py-4 text-[11px]"
            style={{ color: "var(--ctp-overlay0)" }}
          >
            Checking Claude, Codex, and Antigravity quotas…
          </div>
        ) : (
          providers.map((quota, idx) => (
            <ProviderSection
              key={quota.provider}
              quota={quota}
              now={now}
              isLast={idx === providers.length - 1}
            />
          ))
        )}
      </div>
    </div>
  );
}

function groupWindows(
  windows: readonly SubscriptionWindow[],
): Array<{ group: string | undefined; items: SubscriptionWindow[] }> {
  const groups: Array<{ group: string | undefined; items: SubscriptionWindow[] }> = [];
  for (const w of windows) {
    const existing = groups.find((g) => g.group === w.group);
    if (existing) {
      existing.items.push(w);
    } else {
      groups.push({ group: w.group, items: [w] });
    }
  }
  return groups;
}

function ProviderSection({
  quota,
  now,
  isLast,
}: {
  quota: SubscriptionQuota;
  now: number;
  isLast: boolean;
}) {
  const grouped = useMemo(() => groupWindows(quota.windows), [quota.windows]);

  return (
    <div
      className="px-3 py-2.5 flex flex-col gap-2"
      style={{
        borderBottom: isLast ? "none" : "1px solid var(--ctp-surface0)",
      }}
    >
      {/* Provider header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-text)" }}
          >
            {quota.displayName}
          </span>
          {quota.planLabel && (
            <span
              className="px-1.5 py-0.5 rounded text-[9px] font-medium"
              style={{
                backgroundColor: "var(--ctp-surface0)",
                color: "var(--ctp-subtext0)",
              }}
            >
              {quota.planLabel}
            </span>
          )}
        </div>

        <ProviderStatusBadge quota={quota} now={now} />
      </div>

      {/* Quota windows */}
      {quota.status === "ok" && quota.windows.length > 0 && (
        <div className="flex flex-col gap-2">
          {grouped.map(({ group, items }) => (
            <div key={group ?? "__root__"} className="flex flex-col gap-1.5">
              {group && (
                <div
                  className="text-[10px] font-medium"
                  style={{ color: "var(--ctp-overlay0)" }}
                >
                  {group}
                </div>
              )}
              {items.map((w) => (
                <WindowBar key={w.id} window={w} now={now} />
              ))}
            </div>
          ))}
        </div>
      )}

      {/* Extra credits / spend note */}
      {quota.extraNote && (
        <div className="text-[10px]" style={{ color: "var(--ctp-overlay0)" }}>
          {quota.extraNote}
        </div>
      )}

      {/* Diagnostic / error message */}
      {quota.status === "loading" && (
        <div className="text-[10px]" style={{ color: "var(--ctp-overlay0)" }}>
          Checking quota…
        </div>
      )}
      {quota.error && quota.status !== "loading" && (
        <div
          className="text-[10px]"
          style={{
            color:
              quota.status === "error"
                ? "var(--ctp-red)"
                : quota.isStale
                  ? "var(--ctp-yellow)"
                  : "var(--ctp-overlay0)",
          }}
        >
          {quota.error}
        </div>
      )}
    </div>
  );
}

function ProviderStatusBadge({ quota, now }: { quota: SubscriptionQuota; now: number }) {
  if (quota.status === "ok" && quota.isStale) {
    return (
      <span className="text-[10px] font-medium" style={{ color: "var(--ctp-yellow)" }}>
        {quota.fetchedAt !== null ? `stale · ${formatRelativeAge(quota.fetchedAt, now)}` : "stale"}
      </span>
    );
  }
  if (quota.status === "loading") {
    return (
      <span className="text-[10px]" style={{ color: "var(--ctp-overlay0)" }}>
        loading…
      </span>
    );
  }
  if (quota.status === "unavailable") {
    return (
      <span className="text-[10px]" style={{ color: "var(--ctp-overlay0)" }}>
        unavailable
      </span>
    );
  }
  if (quota.status === "error") {
    return (
      <span className="text-[10px] font-medium" style={{ color: "var(--ctp-red)" }}>
        error
      </span>
    );
  }
  return null;
}

function WindowBar({ window: w, now }: { window: SubscriptionWindow; now: number }) {
  const color = usagePercentColor(w.usedPercent);
  const resetText = formatResetCountdown(w.resetsAt, now);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[10px]">
        <span style={{ color: "var(--ctp-subtext0)" }}>{w.label}</span>
        <div className="flex items-center gap-2 tabular-nums">
          {resetText && (
            <span style={{ color: "var(--ctp-overlay0)" }}>
              resets {resetText}
            </span>
          )}
          <span className="font-semibold" style={{ color, minWidth: 28, textAlign: "right" }}>
            {w.usedPercent}%
          </span>
        </div>
      </div>
      <div
        className="w-full h-1.5 rounded-full overflow-hidden"
        style={{ backgroundColor: "var(--ctp-surface0)" }}
      >
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{
            width: `${Math.max(0, Math.min(100, w.usedPercent))}%`,
            backgroundColor: color,
          }}
        />
      </div>
    </div>
  );
}
