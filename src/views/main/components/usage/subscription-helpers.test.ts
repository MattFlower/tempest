import { describe, expect, it } from "bun:test";
import {
  QUICK_POLL_MS,
  REFRESH_INTERVAL_MS,
  REFRESH_SKEW_BUFFER_MS,
  computeNextPollDelayMs,
  createSubscriptionPoller,
  formatRelativeAge,
  formatResetCountdown,
  usagePercentColor,
} from "./subscription-helpers";

describe("subscription UI helpers", () => {
  it("maps usage percentages to green/yellow/red thresholds", () => {
    expect(usagePercentColor(0)).toBe("var(--ctp-green)");
    expect(usagePercentColor(59)).toBe("var(--ctp-green)");
    expect(usagePercentColor(60)).toBe("var(--ctp-yellow)");
    expect(usagePercentColor(84)).toBe("var(--ctp-yellow)");
    expect(usagePercentColor(85)).toBe("var(--ctp-red)");
    expect(usagePercentColor(100)).toBe("var(--ctp-red)");
  });

  it("formats reset countdowns and relative ages", () => {
    const now = 1_000_000;
    expect(formatResetCountdown(null, now)).toBeNull();
    expect(formatResetCountdown(now - 1000, now)).toBe("resetting soon");
    expect(formatResetCountdown(now + 45 * 60_000, now)).toBe("in 45m");
    expect(formatResetCountdown(now + 3 * 3600_000 + 15 * 60_000, now)).toBe("in 3h 15m");
    expect(formatResetCountdown(now + 2 * 86_400_000 + 4 * 3600_000, now)).toBe("in 2d 4h");

    expect(formatRelativeAge(now - 10_000, now)).toBe("just now");
    expect(formatRelativeAge(now - 12 * 60_000, now)).toBe("12m ago");
    expect(formatRelativeAge(now - 3 * 3600_000, now)).toBe("3h ago");
  });

  it("schedules next poll past the backend TTL with skew buffer", () => {
    const startedAt = 10_000;
    // Scheduled immediately at cycle start: waits full interval + buffer
    expect(computeNextPollDelayMs(startedAt, startedAt)).toBe(
      REFRESH_INTERVAL_MS + REFRESH_SKEW_BUFFER_MS,
    );
    // Scheduled 12s after cycle start: subtracts elapsed time
    expect(computeNextPollDelayMs(startedAt, startedAt + 12_000)).toBe(
      REFRESH_INTERVAL_MS + REFRESH_SKEW_BUFFER_MS - 12_000,
    );
    // Never returns less than the buffer even if clock jumped past target
    expect(computeNextPollDelayMs(startedAt, startedAt + REFRESH_INTERVAL_MS + 60_000)).toBe(
      REFRESH_SKEW_BUFFER_MS,
    );
  });
});

describe("createSubscriptionPoller", () => {
  function createFakeClock(startMs = 1_000_000) {
    let now = startMs;
    let nextId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();

    return {
      now: () => now,
      setTimer: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { fireAt: now + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id: ReturnType<typeof setTimeout>) => {
        timers.delete(id as unknown as number);
      },
      async advanceBy(ms: number) {
        const target = now + ms;
        for (;;) {
          let soonestId: number | null = null;
          let soonestAt = Infinity;
          for (const [id, t] of timers) {
            if (t.fireAt <= target && t.fireAt < soonestAt) {
              soonestAt = t.fireAt;
              soonestId = id;
            }
          }
          if (soonestId === null) break;
          const t = timers.get(soonestId)!;
          timers.delete(soonestId);
          now = t.fireAt;
          t.fn();
          await Promise.resolve();
          await Promise.resolve();
        }
        now = target;
      },
      pendingCount: () => timers.size,
    };
  }

  it("quick-polls while refreshing, retries on RPC failure, and schedules next 5m cycle", async () => {
    const flush = async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };
    const clock = createFakeClock();
    const responses: Array<{ isRefreshing: boolean } | null> = [
      null, // initial RPC failure -> quick retry
      { isRefreshing: true }, // probes running -> quick poll
      { isRefreshing: false }, // settled
      { isRefreshing: false }, // next 5m cycle
    ];
    const calls: boolean[] = [];

    const poller = createSubscriptionPoller({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      isHidden: () => false,
      fetchUsage: async (force) => {
        calls.push(force);
        return responses.length > 0 ? responses.shift()! : { isRefreshing: false };
      },
    });

    poller.start();
    await flush();
    expect(calls).toEqual([false]);

    // Quick-retry after initial RPC failure
    await clock.advanceBy(QUICK_POLL_MS);
    await flush();
    expect(calls).toEqual([false, false]);

    // Quick-poll while isRefreshing is true
    await clock.advanceBy(QUICK_POLL_MS);
    await flush();
    expect(calls).toEqual([false, false, false]);

    // No more quick polls once settled
    await clock.advanceBy(QUICK_POLL_MS * 2);
    await flush();
    expect(calls).toEqual([false, false, false]);

    // Next 5-minute cycle fires right after REFRESH_INTERVAL_MS + buffer
    await clock.advanceBy(REFRESH_INTERVAL_MS);
    await flush();
    expect(calls).toEqual([false, false, false, false]);

    poller.stop();
    expect(clock.pendingCount()).toBe(0);
  });

  it("pauses when window is hidden, resumes on visibility change, and resets timer on manual refresh", async () => {
    const clock = createFakeClock();
    let hidden = false;
    const calls: boolean[] = [];

    const poller = createSubscriptionPoller({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      isHidden: () => hidden,
      fetchUsage: async (force) => {
        calls.push(force);
        return { isRefreshing: false };
      },
    });

    poller.start();
    await Promise.resolve();
    expect(calls).toEqual([false]);

    // Hide window -> clears timers and does not poll while hidden
    hidden = true;
    poller.handleVisibilityChange();
    expect(clock.pendingCount()).toBe(0);

    // 10 minutes pass while hidden -> still no polls
    await clock.advanceBy(10 * 60_000);
    expect(calls).toEqual([false]);

    // Window becomes visible -> past interval, immediately polls
    hidden = false;
    poller.handleVisibilityChange();
    await Promise.resolve();
    expect(calls).toEqual([false, false]);

    // Manual refresh 2 minutes later resets the next auto-poll 5m from now
    await clock.advanceBy(2 * 60_000);
    await poller.triggerManualRefresh();
    expect(calls).toEqual([false, false, true]);

    // 3m + 5s later (5m after previous auto-poll, but only 3m after manual) -> should NOT poll yet
    await clock.advanceBy(3 * 60_000 + 5_000);
    expect(calls).toEqual([false, false, true]);

    // Remaining 2m later -> now fires the next auto-poll
    await clock.advanceBy(2 * 60_000);
    expect(calls).toEqual([false, false, true, false]);

    poller.stop();
  });
});
