import { describe, expect, test } from "bun:test";
import {
  applyWebviewVisibility,
  observeWebviewInit,
  syncWebviewVisibilityWhenReady,
  type SyncVisibilityTimerApi,
  type VisibilityWebview,
} from "./webview-visibility";

function createFakeWebview(initialId: number | null | undefined = null) {
  const calls: string[] = [];
  const el = {
    webviewId: initialId,
    passthroughEnabled: false,
    isConnected: true,
    style: { display: "" },
    toggleHidden(value?: boolean) {
      calls.push(`hidden:${String(value)}`);
    },
    togglePassthrough(value?: boolean) {
      this.passthroughEnabled = Boolean(value);
      calls.push(`passthrough:${String(value)}`);
    },
    syncDimensions(force?: boolean) {
      calls.push(`sync:${String(force)}`);
    },
  };
  return { el: el as unknown as VisibilityWebview, raw: el, calls };
}

function createFakeTimers() {
  let currentTime = 0;
  let nextId = 1;
  const rafs = new Map<number, () => void>();
  const timeouts = new Map<number, { cb: () => void; due: number; delay: number }>();
  const scheduledDelays: number[] = [];

  const api: SyncVisibilityTimerApi = {
    now: () => currentTime,
    requestAnimationFrame(cb) {
      const id = nextId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
    setTimeout(cb, ms) {
      const id = nextId++;
      scheduledDelays.push(ms);
      timeouts.set(id, { cb, due: currentTime + ms, delay: ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      timeouts.delete(id as unknown as number);
    },
  };

  const flushRaf = () => {
    const entries = [...rafs.entries()];
    rafs.clear();
    for (const [, cb] of entries) cb();
  };

  const advance = (ms: number) => {
    const target = currentTime + ms;
    while (true) {
      let nextEntry: [number, { cb: () => void; due: number; delay: number }] | null = null;
      for (const entry of timeouts.entries()) {
        if (entry[1].due <= target && (!nextEntry || entry[1].due < nextEntry[1].due)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      const [id, item] = nextEntry;
      timeouts.delete(id);
      currentTime = item.due;
      item.cb();
    }
    currentTime = target;
  };

  return {
    api,
    flushRaf,
    advance,
    scheduledDelays,
    pendingCount: () => rafs.size + timeouts.size,
  };
}

describe("applyWebviewVisibility", () => {
  test("applies display:none immediately while uninitialized and reports not ready", () => {
    const { el, raw, calls } = createFakeWebview(null);
    const ready = applyWebviewVisibility(el, false, () => calls.push("autoMask"));
    expect(ready).toBe(false);
    expect(raw.style.display).toBe("none");
    expect(calls).toEqual([]);
  });

  test("hides, enables passthrough, and sets display:none once initialized", () => {
    const { el, raw, calls } = createFakeWebview(7);
    const ready = applyWebviewVisibility(el, false, () => calls.push("autoMask"));
    expect(ready).toBe(true);
    expect(raw.style.display).toBe("none");
    expect(calls).toEqual(["hidden:true", "passthrough:true"]);
  });

  test("restores display, clears passthrough, syncs masks, then unhides when showing", () => {
    const { el, raw, calls } = createFakeWebview(7);
    raw.style.display = "none";
    const ready = applyWebviewVisibility(el, true, () => calls.push("autoMask"));
    expect(ready).toBe(true);
    expect(raw.style.display).toBe("");
    expect(calls).toEqual(["passthrough:false", "autoMask", "hidden:false"]);
  });
});

describe("syncWebviewVisibilityWhenReady", () => {
  test("retries until webviewId is assigned and applies the latest hidden state", () => {
    const { el, raw, calls } = createFakeWebview(null);
    const timers = createFakeTimers();
    const shouldShow = false;

    const stop = syncWebviewVisibilityWhenReady(el, () => shouldShow, {
      fastPollIntervalMs: 50,
      slowPollIntervalMs: 250,
      fastPhaseMs: 200,
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });

    try {
      expect(raw.style.display).toBe("none");
      expect(calls).toEqual([]);

      // First rAF fires while still uninitialized -> schedules fast poll.
      timers.flushRaf();
      expect(calls).toEqual([]);
      expect(timers.scheduledDelays).toEqual([50]);

      // Simulate async webviewTagInit completing on the next poll tick.
      raw.webviewId = 42;
      timers.advance(50);

      expect(calls).toEqual(["hidden:true", "passthrough:true"]);
      expect(raw.style.display).toBe("none");
      expect(timers.pendingCount()).toBe(0);
    } finally {
      stop();
    }
  });

  test("uses the latest visibility if it flips before webviewId resolves", () => {
    const { el, raw, calls } = createFakeWebview(null);
    const timers = createFakeTimers();
    let shouldShow = true;

    const stop = syncWebviewVisibilityWhenReady(el, () => shouldShow, {
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });

    try {
      // Tab starts visible, then user switches away before native init finishes.
      shouldShow = false;
      raw.webviewId = 99;
      timers.flushRaf();

      expect(calls).toEqual(["hidden:true", "passthrough:true"]);
      expect(raw.style.display).toBe("none");
      expect(timers.pendingCount()).toBe(0);
    } finally {
      stop();
    }
  });

  test("backs off to slow polling during slow startup and still applies when init finishes", () => {
    const { el, raw, calls } = createFakeWebview(null);
    const timers = createFakeTimers();

    const stop = syncWebviewVisibilityWhenReady(el, () => false, {
      fastPollIntervalMs: 50,
      slowPollIntervalMs: 250,
      fastPhaseMs: 100,
      warnAfterMs: 10_000,
      maxWaitMs: 60_000,
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });

    try {
      timers.flushRaf();
      // Well past 10s — polling backs off to 250ms and keeps waiting.
      timers.advance(15_000);
      expect(timers.scheduledDelays[0]).toBe(50);
      expect(timers.scheduledDelays[timers.scheduledDelays.length - 1]).toBe(250);
      expect(timers.pendingCount()).toBe(1);

      raw.webviewId = 12;
      timers.advance(250);
      expect(calls).toEqual(["hidden:true", "passthrough:true"]);
      expect(timers.pendingCount()).toBe(0);
    } finally {
      stop();
    }
  });

  test("stops polling after maxWaitMs if native init never resolves", () => {
    const { el, calls } = createFakeWebview(null);
    const timers = createFakeTimers();

    const stop = syncWebviewVisibilityWhenReady(el, () => false, {
      fastPollIntervalMs: 50,
      slowPollIntervalMs: 250,
      fastPhaseMs: 100,
      warnAfterMs: 10_000,
      maxWaitMs: 60_000,
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });

    try {
      timers.flushRaf();
      timers.advance(65_000);
      expect(timers.pendingCount()).toBe(0);
      expect(calls).toEqual([]);
    } finally {
      stop();
    }
  });

  test("shows, syncs masks, and unhides after a delayed init", () => {
    const { el, raw, calls } = createFakeWebview(null);
    const timers = createFakeTimers();

    const stop = syncWebviewVisibilityWhenReady(el, () => true, {
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });

    try {
      expect(raw.style.display).toBe("");
      expect(calls).toEqual([]);

      timers.flushRaf();
      raw.webviewId = 5;
      timers.advance(50);

      expect(calls).toEqual(["passthrough:false", "autoMask", "hidden:false"]);
      expect(timers.pendingCount()).toBe(0);
    } finally {
      stop();
    }
  });

  test("stop() cancels a pending rAF or timeout immediately", () => {
    const { el, raw, calls } = createFakeWebview(null);
    const timers = createFakeTimers();

    // Cancel while rAF is pending.
    const stopRaf = syncWebviewVisibilityWhenReady(el, () => false, {
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });
    expect(timers.pendingCount()).toBe(1);
    stopRaf();
    expect(timers.pendingCount()).toBe(0);

    // Cancel while a poll timeout is pending.
    const stopTimeout = syncWebviewVisibilityWhenReady(el, () => false, {
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });
    timers.flushRaf();
    expect(timers.pendingCount()).toBe(1);
    stopTimeout();
    expect(timers.pendingCount()).toBe(0);

    raw.webviewId = 15;
    timers.advance(500);
    expect(calls).toEqual([]);
  });

  test("stops polling if the element is disconnected before init finishes", () => {
    const { el, raw, calls } = createFakeWebview(null);
    const timers = createFakeTimers();

    const stop = syncWebviewVisibilityWhenReady(el, () => false, {
      onSync: () => calls.push("autoMask"),
      timers: timers.api,
    });

    try {
      timers.flushRaf();
      expect(timers.pendingCount()).toBe(1);

      raw.isConnected = false;
      timers.advance(50);
      expect(calls).toEqual([]);
      expect(timers.pendingCount()).toBe(0);
    } finally {
      stop();
    }
  });
});

describe("observeWebviewInit", () => {
  test("re-applies visibility on initial id assignment and if re-initialized with a new webviewId", () => {
    const savedMO = (globalThis as Record<string, unknown>).MutationObserver;
    const observerCallbacks: Array<() => void> = [];
    let disconnected = false;
    (globalThis as Record<string, unknown>).MutationObserver = class {
      constructor(cb: () => void) {
        observerCallbacks.push(cb);
      }
      observe() {}
      disconnect() {
        disconnected = true;
      }
    };

    try {
      const { el, raw, calls } = createFakeWebview(null);
      const stop = observeWebviewInit(el, () => false, () => calls.push("autoMask"));
      const trigger = () => observerCallbacks.forEach((cb) => cb());

      // Initial native init completes (webviewId = 3, id mutated).
      raw.webviewId = 3;
      trigger();
      expect(calls).toEqual(["hidden:true", "passthrough:true"]);

      // Duplicate mutation for same webviewId is ignored.
      trigger();
      expect(calls).toEqual(["hidden:true", "passthrough:true"]);

      // Simulated DOM re-parenting triggers a fresh native init (webviewId = 4).
      raw.webviewId = 4;
      trigger();
      expect(calls).toEqual(["hidden:true", "passthrough:true", "hidden:true", "passthrough:true"]);

      stop();
      expect(disconnected).toBe(true);
    } finally {
      if (savedMO === undefined) delete (globalThis as Record<string, unknown>).MutationObserver;
      else (globalThis as Record<string, unknown>).MutationObserver = savedMO;
    }
  });
});
