// ============================================================
// Native <electrobun-webview> visibility synchronization.
//
// Electrobun creates the native WKWebView asynchronously
// (`connectedCallback → rAF → await request("webviewTagInit")`).
// Until `webviewId` is assigned a number, `toggleHidden()` and
// `togglePassthrough()` are silent no-ops. Calling them while
// hiding a newly mounted browser tab drops the hide request and
// leaves the native WKWebView visible and interactive over other
// tabs once init finishes.
// ============================================================

import { syncAutoMask, type AutoMaskWebview } from "./auto-mask";

export interface VisibilityWebview extends AutoMaskWebview {
  toggleHidden(value?: boolean): void;
}

/**
 * Apply the desired visibility state to a native `<electrobun-webview>`.
 *
 * Returns `true` when the native view is ready (`webviewId` is a number)
 * so `toggleHidden` / `togglePassthrough` took effect; returns `false` if
 * the element is still initializing and needs a retry once `webviewId` arrives.
 */
export function applyWebviewVisibility(
  el: VisibilityWebview,
  shouldShow: boolean,
  onSync: (webview: AutoMaskWebview) => void = syncAutoMask,
): boolean {
  const ready = typeof el.webviewId === "number";
  try {
    if (shouldShow) {
      // Restore layout first so the rect is non-zero, then let auto-mask
      // push the current masks (it may also re-enable passthrough if an
      // overlay is still open) before the native view is unhidden, so it
      // never paints a frame with the mask from before it was hidden.
      el.style.display = "";
      if (ready) {
        el.togglePassthrough(false);
        onSync(el);
        el.toggleHidden(false);
      }
    } else {
      if (ready) {
        el.toggleHidden(true);
        el.togglePassthrough(true);
      }
      el.style.display = "none";
    }
  } catch {
    return false;
  }
  return ready;
}

export interface SyncVisibilityTimerApi {
  now(): number;
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export interface SyncVisibilityOptions {
  fastPollIntervalMs?: number;
  slowPollIntervalMs?: number;
  fastPhaseMs?: number;
  warnAfterMs?: number;
  maxWaitMs?: number;
  onSync?: (webview: AutoMaskWebview) => void;
  timers?: SyncVisibilityTimerApi;
}

const defaultTimers: SyncVisibilityTimerApi = {
  now: () => Date.now(),
  requestAnimationFrame:
    typeof requestAnimationFrame === "function"
      ? (cb) => requestAnimationFrame(cb)
      : undefined,
  cancelAnimationFrame:
    typeof cancelAnimationFrame === "function"
      ? (id) => cancelAnimationFrame(id)
      : undefined,
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/**
 * Observe `id` attribute mutations on `<electrobun-webview>` for its entire
 * mounted lifetime. Electrobun's `initWebview()` sets
 * `this.id = "electrobun-webview-" + webviewId` immediately after creating the
 * native view, so observing `id` reacts on the next microtask both on initial
 * mount (eliminating any poll-window flash) and if a DOM move ever causes
 * `connectedCallback` to re-run `initWebview()` with a new native `webviewId`.
 */
export function observeWebviewInit(
  el: VisibilityWebview,
  getShouldShow: () => boolean,
  onSync: (webview: AutoMaskWebview) => void = syncAutoMask,
): () => void {
  if (typeof MutationObserver !== "function") return () => {};
  let lastAppliedId: number | null =
    typeof el.webviewId === "number" ? el.webviewId : null;

  const observer = new MutationObserver(() => {
    if (typeof el.webviewId === "number" && el.webviewId !== lastAppliedId) {
      lastAppliedId = el.webviewId;
      applyWebviewVisibility(el, getShouldShow(), onSync);
    }
  });
  observer.observe(el, { attributes: true, attributeFilter: ["id"] });
  return () => observer.disconnect();
}

/**
 * Apply `getShouldShow()` immediately; if the `<electrobun-webview>` has not
 * finished native initialization yet (`webviewId` is not a number), keep
 * retrying on the next animation frame and then with a fast→slow poll until
 * `webviewId` is assigned, the element is disconnected, or `maxWaitMs` elapses.
 *
 * Returns a cleanup function that cancels any pending retry.
 */
export function syncWebviewVisibilityWhenReady(
  el: VisibilityWebview,
  getShouldShow: () => boolean,
  options: SyncVisibilityOptions = {},
): () => void {
  const {
    fastPollIntervalMs = 50,
    slowPollIntervalMs = 250,
    fastPhaseMs = 2_000,
    warnAfterMs = 10_000,
    maxWaitMs = 60_000,
    onSync = syncAutoMask,
    timers = defaultTimers,
  } = options;

  if (applyWebviewVisibility(el, getShouldShow(), onSync)) {
    return () => {};
  }

  let stopped = false;
  let warned = false;
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const startedAt = timers.now();

  const stop = () => {
    stopped = true;
    if (rafId !== null) {
      timers.cancelAnimationFrame?.(rafId);
      rafId = null;
    }
    if (timeoutId !== null) {
      timers.clearTimeout(timeoutId);
      timeoutId = null;
    }
  };

  const scheduleNext = () => {
    if (stopped) return;
    const elapsed = timers.now() - startedAt;
    if (elapsed >= maxWaitMs) {
      console.warn(
        `[BrowserPane] <electrobun-webview> failed to initialize within ${elapsed}ms; stopping visibility polling`,
      );
      stop();
      return;
    }
    if (!warned && elapsed >= warnAfterMs) {
      warned = true;
      console.warn(
        `[BrowserPane] <electrobun-webview> still has no webviewId after ${elapsed}ms; continuing to wait for native init`,
      );
    }
    const delay =
      elapsed < fastPhaseMs
        ? fastPollIntervalMs
        : slowPollIntervalMs;
    timeoutId = timers.setTimeout(() => {
      timeoutId = null;
      retry();
    }, delay);
  };

  const retry = () => {
    if (stopped) return;
    if (el.isConnected === false) {
      stop();
      return;
    }
    if (applyWebviewVisibility(el, getShouldShow(), onSync)) {
      stop();
      return;
    }
    scheduleNext();
  };

  if (timers.requestAnimationFrame) {
    rafId = timers.requestAnimationFrame(() => {
      rafId = null;
      retry();
    });
  } else {
    scheduleNext();
  }

  return stop;
}
