import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  attachAutoMask,
  dropContained,
  MASK_ATTRIBUTE,
  maskSelectorFor,
  rectContains,
  rectsOverlap,
  resetAutoMaskForTests,
  syncAutoMask,
  type AutoMaskWebview,
  type Rect,
} from "./auto-mask";

const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

describe("auto-mask geometry", () => {
  test("rectsOverlap treats touching edges as non-overlapping", () => {
    expect(rectsOverlap(r(0, 0, 10, 10), r(5, 5, 10, 10))).toBe(true);
    expect(rectsOverlap(r(0, 0, 10, 10), r(10, 0, 10, 10))).toBe(false);
    expect(rectsOverlap(r(0, 0, 10, 10), r(0, 20, 10, 10))).toBe(false);
  });

  test("rectContains", () => {
    expect(rectContains(r(0, 0, 100, 100), r(10, 10, 20, 20))).toBe(true);
    expect(rectContains(r(0, 0, 100, 100), r(90, 90, 20, 20))).toBe(false);
  });

  test("dropContained removes nested rects (even-odd fill would un-mask them)", () => {
    const backdrop = { id: "backdrop", rect: r(0, 0, 100, 100) };
    const dialog = { id: "dialog", rect: r(20, 20, 40, 40) };
    const menu = { id: "menu", rect: r(90, 90, 40, 40) };
    expect(dropContained([dialog, backdrop, menu]).map((e) => e.id)).toEqual(["backdrop", "menu"]);
  });

  test("dropContained keeps exactly one of two identical rects", () => {
    const a = { id: "a", rect: r(0, 0, 10, 10) };
    const b = { id: "b", rect: r(0, 0, 10, 10) };
    expect(dropContained([a, b]).map((e) => e.id)).toEqual(["a"]);
  });

  test("maskSelectorFor contains no comma (the masks attribute is comma-split)", () => {
    expect(maskSelectorFor("browser-abc")).toBe('[data-tempest-mask~="browser-abc"]');
  });
});

// Minimal DOM harness to test attachAutoMask / syncAutoMask lifecycle in Bun.
class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  isConnected = true;
  attrs = new Map<string, string>();
  rect: Rect;
  style: {
    position: string;
    backgroundColor: string;
    pointerEvents: string;
    display: string;
    visibility: string;
    opacity: string;
  };

  constructor(
    tagName: string,
    rect: Rect,
    style: Partial<FakeElement["style"]> = {},
  ) {
    this.tagName = tagName;
    this.rect = rect;
    this.style = {
      position: "static",
      backgroundColor: "transparent",
      pointerEvents: "auto",
      display: "block",
      visibility: "visible",
      opacity: "1",
      ...style,
    };
  }

  hasAttribute(name: string) {
    return this.attrs.has(name);
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  getBoundingClientRect() {
    return this.rect;
  }
  checkVisibility() {
    return this.isConnected && this.style.display !== "none" && this.style.opacity !== "0";
  }
  contains(other: unknown): boolean {
    return other === this || this.children.some((c) => c.contains(other));
  }
  querySelectorAll() {
    const all: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        all.push(child);
        walk(child);
      }
    };
    walk(this);
    return all;
  }
}

class FakeWebview extends FakeElement {
  webviewId: number | null | undefined = 1;
  passthroughEnabled = false;
  syncCalls: boolean[] = [];
  passthroughCalls: boolean[] = [];
  throwOnSync = false;

  constructor(rect: Rect) {
    super("ELECTROBUN-WEBVIEW", rect);
  }

  syncDimensions(force = false) {
    if (this.throwOnSync) throw new Error("not ready");
    this.syncCalls.push(force);
  }

  togglePassthrough(value?: boolean) {
    const next = value ?? !this.passthroughEnabled;
    this.passthroughEnabled = next;
    this.passthroughCalls.push(next);
  }
}

describe("attachAutoMask lifecycle", () => {
  const savedGlobals = new Map<string, unknown>();
  let mutationCallback: ((records: Array<{ type: string; addedNodes: unknown[]; removedNodes: unknown[] }>) => void) | null = null;
  let rafQueue: Array<() => void> = [];
  let resizeCallbacks: Array<() => void> = [];

  const flushRaf = () => {
    const pending = rafQueue;
    rafQueue = [];
    for (const cb of pending) cb();
  };

  beforeAll(() => {
    for (const key of [
      "Element",
      "HTMLElement",
      "document",
      "getComputedStyle",
      "MutationObserver",
      "requestAnimationFrame",
      "ResizeObserver",
    ]) {
      savedGlobals.set(key, (globalThis as Record<string, unknown>)[key]);
    }

    const body = new FakeElement("BODY", r(0, 0, 1200, 800));
    Object.assign(globalThis, {
      Element: FakeElement,
      HTMLElement: FakeElement,
      document: { body },
      getComputedStyle: (el: FakeElement) => el.style,
      MutationObserver: class {
        constructor(cb: typeof mutationCallback) {
          mutationCallback = cb;
        }
        observe() {}
        disconnect() {}
      },
      requestAnimationFrame: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      ResizeObserver: class {
        cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
        }
        observe() {
          resizeCallbacks.push(this.cb);
        }
        disconnect() {
          resizeCallbacks = resizeCallbacks.filter((c) => c !== this.cb);
        }
      },
    });
  });

  afterAll(() => {
    resetAutoMaskForTests();
    for (const [key, value] of savedGlobals) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
      else (globalThis as Record<string, unknown>)[key] = value;
    }
  });

  function emitChildList(addedNodes: FakeElement[], removedNodes: FakeElement[]) {
    for (const n of removedNodes) n.isConnected = false;
    for (const n of addedNodes) n.isConnected = true;
    mutationCallback?.([{ type: "childList", addedNodes, removedNodes }]);
    flushRaf();
  }

  test("re-syncs cleared mask when webview returns from hidden (0x0) after overlay closes", () => {
    const viewRect = r(240, 110, 900, 650);
    const webview = new FakeWebview(viewRect);
    const detach = attachAutoMask(webview as unknown as AutoMaskWebview, "browser-1");

    try {
      // Initial sync with no overlays.
      expect(webview.syncCalls).toEqual([true]);
      webview.syncCalls = [];

      // Command palette opens over the browser.
      const backdrop = new FakeElement("DIV", r(0, 0, 1200, 800), { position: "fixed" });
      const palette = new FakeElement("DIV", r(375, 180, 450, 350), {
        backgroundColor: "rgb(58, 58, 58)",
      });
      backdrop.children.push(palette);
      emitChildList([backdrop], []);

      expect(palette.getAttribute(MASK_ATTRIBUTE)).toBe("browser-1");
      expect(webview.syncCalls).toEqual([true]);
      expect(webview.passthroughEnabled).toBe(true);
      webview.syncCalls = [];
      webview.passthroughCalls = [];

      // User picks a command that switches tabs: BrowserPane sets display:none
      // (0x0 rect) before auto-mask's rAF runs after the palette unmounts.
      webview.rect = r(0, 0, 0, 0);
      emitChildList([], [backdrop]);

      // Token is cleaned up, but syncDimensions must NOT be called while 0x0
      // (Electrobun drops 0x0 resizes) and signature must remain stale.
      expect(palette.getAttribute(MASK_ATTRIBUTE)).toBeNull();
      expect(webview.syncCalls).toEqual([]);
      expect(webview.passthroughCalls).toEqual([]);

      // User switches back to the browser tab at the exact same rect.
      webview.rect = viewRect;
      webview.passthroughEnabled = false;
      syncAutoMask(webview as unknown as AutoMaskWebview);

      // Must force syncDimensions(true) so the native layer drops the old palette mask.
      expect(webview.syncCalls).toEqual([true]);

      // Subsequent syncs with no changes do not re-send.
      webview.syncCalls = [];
      syncAutoMask(webview as unknown as AutoMaskWebview);
      expect(webview.syncCalls).toEqual([]);
    } finally {
      detach();
    }
  });

  test("defers mask sync until webviewId is assigned", () => {
    const webview = new FakeWebview(r(240, 110, 900, 650));
    webview.webviewId = null;
    const detach = attachAutoMask(webview as unknown as AutoMaskWebview, "browser-2");

    const popup = new FakeElement("DIV", r(300, 200, 200, 150), {
      position: "fixed",
      backgroundColor: "rgb(58, 58, 58)",
    });

    try {
      emitChildList([popup], []);
      expect(popup.getAttribute(MASK_ATTRIBUTE)).toBe("browser-2");
      expect(webview.syncCalls).toEqual([]);

      webview.webviewId = 2;
      syncAutoMask(webview as unknown as AutoMaskWebview);
      expect(webview.syncCalls).toEqual([true]);
    } finally {
      emitChildList([], [popup]);
      detach();
    }
  });

  test("retries mask sync if syncDimensions throws", () => {
    const webview = new FakeWebview(r(240, 110, 900, 650));
    webview.throwOnSync = true;
    const detach = attachAutoMask(webview as unknown as AutoMaskWebview, "browser-3");

    try {
      expect(webview.syncCalls).toEqual([]);

      webview.throwOnSync = false;
      syncAutoMask(webview as unknown as AutoMaskWebview);
      expect(webview.syncCalls).toEqual([true]);
    } finally {
      detach();
    }
  });

  test("forces a mask sync when revealed by something other than BrowserPane", () => {
    const viewRect = r(240, 110, 900, 650);
    const webview = new FakeWebview(viewRect);
    const detach = attachAutoMask(webview as unknown as AutoMaskWebview, "browser-4");

    try {
      expect(webview.syncCalls).toEqual([true]);
      webview.syncCalls = [];

      // An ancestor goes display:none, then comes back at the same rect with
      // no mask change. The ResizeObserver fires on both transitions.
      webview.rect = r(0, 0, 0, 0);
      resizeCallbacks.forEach((cb) => cb());
      expect(webview.syncCalls).toEqual([]);

      webview.rect = viewRect;
      resizeCallbacks.forEach((cb) => cb());
      expect(webview.syncCalls).toEqual([true]);

      webview.syncCalls = [];
      resizeCallbacks.forEach((cb) => cb());
      expect(webview.syncCalls).toEqual([]);
    } finally {
      detach();
    }
    expect(resizeCallbacks).toEqual([]);
  });

  test("treats an un-upgraded element (webviewId undefined) as not ready", () => {
    const webview = new FakeWebview(r(240, 110, 900, 650));
    webview.webviewId = undefined;
    const detach = attachAutoMask(webview as unknown as AutoMaskWebview, "browser-5");

    try {
      expect(webview.syncCalls).toEqual([]);
      expect(webview.passthroughCalls).toEqual([]);

      webview.webviewId = 5;
      syncAutoMask(webview as unknown as AutoMaskWebview);
      expect(webview.syncCalls).toEqual([true]);
    } finally {
      detach();
    }
  });

  test("does not enable passthrough for a pointer-events:none covering wrapper unless an interactive child is present", () => {
    const webview = new FakeWebview(r(240, 110, 900, 650));
    const detach = attachAutoMask(webview as unknown as AutoMaskWebview, "browser-6");

    const inertHost = new FakeElement("DIV", r(0, 0, 1200, 800), {
      position: "fixed",
      pointerEvents: "none",
    });
    const passiveToast = new FakeElement("DIV", r(500, 700, 200, 40), {
      backgroundColor: "rgb(58, 58, 58)",
      pointerEvents: "none",
    });
    const interactivePopup = new FakeElement("DIV", r(400, 300, 200, 120), {
      backgroundColor: "rgb(58, 58, 58)",
      pointerEvents: "auto",
    });
    const neighboringPopup = new FakeElement("DIV", r(20, 200, 180, 120), {
      backgroundColor: "rgb(58, 58, 58)",
      pointerEvents: "auto",
    });

    try {
      // Idle pointer-events:none full-viewport host (e.g. Monaco hover host).
      emitChildList([inertHost], []);
      expect(webview.passthroughEnabled).toBe(false);

      // Decorative pointer-events:none child inside it is masked, but leaves browser clickable.
      inertHost.children.push(passiveToast);
      emitChildList([passiveToast], []);
      expect(passiveToast.getAttribute(MASK_ATTRIBUTE)).toBe("browser-6");
      expect(webview.passthroughEnabled).toBe(false);

      // Interactive overlapping child inside it enables passthrough so clicks reach the popup.
      inertHost.children.push(interactivePopup);
      emitChildList([interactivePopup], []);
      expect(interactivePopup.getAttribute(MASK_ATTRIBUTE)).toBe("browser-6");
      expect(webview.passthroughEnabled).toBe(true);

      // Interactive non-overlapping child under a fixed host also enables passthrough
      // so clicking the browser dismisses the popup in a neighbouring pane.
      inertHost.children = [passiveToast, neighboringPopup];
      emitChildList([neighboringPopup], [interactivePopup]);
      expect(neighboringPopup.getAttribute(MASK_ATTRIBUTE)).toBeNull();
      expect(webview.passthroughEnabled).toBe(true);

      // Removing the interactive child restores browser interactivity.
      inertHost.children = [passiveToast];
      emitChildList([], [neighboringPopup]);
      expect(webview.passthroughEnabled).toBe(false);
    } finally {
      emitChildList([], [inertHost, passiveToast, interactivePopup, neighboringPopup]);
      detach();
    }
  });

  test("keeps passthrough enabled for an interactive covering backdrop with no background", () => {
    const webview = new FakeWebview(r(240, 110, 900, 650));
    const detach = attachAutoMask(webview as unknown as AutoMaskWebview, "browser-7");

    // Transparent full-viewport click-outside backdrop (default pointer-events: auto).
    const backdrop = new FakeElement("DIV", r(0, 0, 1200, 800), {
      position: "fixed",
      pointerEvents: "auto",
    });

    try {
      emitChildList([backdrop], []);
      expect(webview.passthroughEnabled).toBe(true);

      emitChildList([], [backdrop]);
      expect(webview.passthroughEnabled).toBe(false);
    } finally {
      emitChildList([], [backdrop]);
      detach();
    }
  });
});
