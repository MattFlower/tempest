// ============================================================
// Pure formatting & polling-cadence helpers for SubscriptionItem.
// Kept separate from React/RPC imports so they can be unit-tested
// directly under `bun test` without browser globals.
// ============================================================

export const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
export const REFRESH_SKEW_BUFFER_MS = 1_000; // avoid firing slightly before backend 5-minute TTL
export const QUICK_POLL_MS = 2_500;
export const QUICK_POLL_MAX_MS = 45_000;

/**
 * Window event dispatched whenever a footer popover opens so neighbouring
 * footer popovers (UsageItem / SubscriptionItem) close immediately instead of
 * overlapping or causing even-odd XOR artifacts in auto-mask over browser panes.
 */
export const FOOTER_POPOVER_OPEN_EVENT = "tempest:footer-popover-open";

export function usagePercentColor(usedPercent: number): string {
  if (usedPercent >= 85) return "var(--ctp-red)";
  if (usedPercent >= 60) return "var(--ctp-yellow)";
  return "var(--ctp-green)";
}

export function formatResetCountdown(
  resetsAt: number | null,
  now: number = Date.now(),
): string | null {
  if (resetsAt === null) return null;
  const diffMs = resetsAt - now;
  if (diffMs <= 0) return "resetting soon";

  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `in ${totalMins}m`;

  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) {
    return remMins > 0 ? `in ${totalHours}h ${remMins}m` : `in ${totalHours}h`;
  }

  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
}

export function computeNextPollDelayMs(
  cycleStartedAt: number,
  now: number,
  intervalMs: number = REFRESH_INTERVAL_MS,
  bufferMs: number = REFRESH_SKEW_BUFFER_MS,
): number {
  const targetAt = cycleStartedAt + intervalMs + bufferMs;
  return Math.max(bufferMs, targetAt - now);
}

export function formatRelativeAge(from: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - from) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

export interface SubscriptionPollerDeps {
  fetchUsage: (forceRefresh: boolean) => Promise<{ isRefreshing: boolean } | null>;
  isHidden: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  intervalMs?: number;
  bufferMs?: number;
  quickPollMs?: number;
  quickPollMaxMs?: number;
}

export interface SubscriptionPoller {
  start: () => void;
  stop: () => void;
  handleVisibilityChange: () => void;
  triggerManualRefresh: () => Promise<{ isRefreshing: boolean } | null>;
}

/**
 * Framework-agnostic polling loop for SubscriptionItem so the refresh cadence,
 * quick-retry on RPC failure / in-flight probes, hidden-window pause/resume,
 * and manual-refresh timer reset can be unit-tested deterministically.
 */
export function createSubscriptionPoller(deps: SubscriptionPollerDeps): SubscriptionPoller {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));
  const intervalMs = deps.intervalMs ?? REFRESH_INTERVAL_MS;
  const bufferMs = deps.bufferMs ?? REFRESH_SKEW_BUFFER_MS;
  const quickPollMs = deps.quickPollMs ?? QUICK_POLL_MS;
  const quickPollMaxMs = deps.quickPollMaxMs ?? QUICK_POLL_MAX_MS;

  let stopped = false;
  let nextCycleTimer: ReturnType<typeof setTimeout> | null = null;
  let quickTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCycleStartedAt = 0;

  const clearNextCycleTimer = () => {
    if (nextCycleTimer !== null) {
      clearTimer(nextCycleTimer);
      nextCycleTimer = null;
    }
  };

  const clearQuickTimer = () => {
    if (quickTimer !== null) {
      clearTimer(quickTimer);
      quickTimer = null;
    }
  };

  const scheduleNextCycle = (cycleStartedAt: number) => {
    clearNextCycleTimer();
    if (stopped) return;
    const delay = computeNextPollDelayMs(cycleStartedAt, now(), intervalMs, bufferMs);
    nextCycleTimer = setTimer(() => {
      nextCycleTimer = null;
      runCycle();
    }, delay);
  };

  const runCycle = () => {
    if (stopped) return;
    if (deps.isHidden()) {
      clearNextCycleTimer();
      return;
    }

    const cycleStartedAt = now();
    lastCycleStartedAt = cycleStartedAt;
    scheduleNextCycle(cycleStartedAt);

    const poll = async () => {
      const res = await deps.fetchUsage(false);
      if (stopped || deps.isHidden()) return;
      const shouldQuickRetry = res === null || res.isRefreshing;
      if (shouldQuickRetry && now() - cycleStartedAt < quickPollMaxMs) {
        clearQuickTimer();
        quickTimer = setTimer(() => {
          quickTimer = null;
          void poll();
        }, quickPollMs);
      }
    };

    void poll();
  };

  return {
    start() {
      stopped = false;
      runCycle();
    },
    stop() {
      stopped = true;
      clearQuickTimer();
      clearNextCycleTimer();
    },
    handleVisibilityChange() {
      if (stopped) return;
      if (deps.isHidden()) {
        clearQuickTimer();
        clearNextCycleTimer();
        return;
      }
      const elapsed = now() - lastCycleStartedAt;
      if (lastCycleStartedAt === 0 || elapsed >= intervalMs) {
        runCycle();
      } else {
        scheduleNextCycle(lastCycleStartedAt);
      }
    },
    triggerManualRefresh() {
      clearQuickTimer();
      const startedAt = now();
      lastCycleStartedAt = startedAt;
      scheduleNextCycle(startedAt);
      return deps.fetchUsage(true);
    },
  };
}
