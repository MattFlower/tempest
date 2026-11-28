// ============================================================
// Auto-mask for <electrobun-webview>.
//
// A native webview is a separate layer above the host page, so z-index
// can't place host HTML (dropdowns, dialogs, palettes, tooltips) over it.
// Electrobun's only primitive is a list of CSS selectors whose matching
// elements punch rectangular holes in the native layer.
//
// This module makes that automatic: it tracks positioned host elements,
// works out which ones visibly overlap a given webview, tags them with a
// per-webview token in `data-tempest-mask`, and the webview masks
// `[data-tempest-mask~="<token>"]`. It also flips the webview into pointer
// passthrough while an interactive overlay is open so click-outside
// dismissal reaches the host page.
//
// This used to live in a private Electrobun fork (the `auto-mask`
// attribute). It is now built purely on Electrobun's public webview API:
// the `masks` attribute, `syncDimensions(true)` and `togglePassthrough()`.
// ============================================================

export const MASK_ATTRIBUTE = "data-tempest-mask";
/** Opt an element (not its descendants) out of auto-masking. */
export const NO_MASK_ATTRIBUTE = "data-electrobun-no-mask";

const RECT_LIMIT = 100;
const POLL_INTERVAL_MS = 100;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The subset of the <electrobun-webview> element this module drives. */
export interface AutoMaskWebview extends HTMLElement {
  syncDimensions(force?: boolean): void;
  togglePassthrough(value?: boolean): void;
  /**
   * A number once the native webview exists. Null before that, and
   * undefined on an element the custom element hasn't upgraded yet.
   */
  webviewId?: number | null;
  passthroughEnabled?: boolean;
}

/** CSS selector to put in the webview's `masks` attribute. */
export function maskSelectorFor(token: string): string {
  return `[${MASK_ATTRIBUTE}~="${token}"]`;
}

// ---------------------------------------------------------------------------
// Pure geometry helpers
// ---------------------------------------------------------------------------

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  );
}

export function rectContains(outer: Rect, inner: Rect): boolean {
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.width >= inner.x + inner.width &&
    outer.y + outer.height >= inner.y + inner.height
  );
}

/**
 * Drop entries whose rect is contained within another entry's rect.
 *
 * The native side composes the mask path with an even-odd fill rule, so
 * nested rects XOR back to "visible" — a modal backdrop with a nested
 * dialog would fail to mask the dialog. Of two identical rects the first
 * is kept.
 */
export function dropContained<T extends { rect: Rect }>(entries: T[]): T[] {
  if (entries.length <= 1) return entries;
  return entries.filter((inner, i) => {
    for (let j = 0; j < entries.length; j++) {
      if (i === j) continue;
      const outer = entries[j]!;
      if (
        rectContains(outer.rect, inner.rect) &&
        !(rectContains(inner.rect, outer.rect) && i < j)
      ) {
        return false;
      }
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Document-wide tracker of positioned elements (overlay candidates).
// One MutationObserver regardless of how many webviews are attached.
// ---------------------------------------------------------------------------

const overlayCandidates = new Set<HTMLElement>();
const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;
let notifyScheduled = false;

function isOverlayCandidate(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.tagName === "ELECTROBUN-WEBVIEW") return false;
  if (el.hasAttribute(NO_MASK_ATTRIBUTE)) return false;
  // getComputedStyle is the only reliable way to detect class-driven
  // positioning. It's expensive, hence the cached candidate set.
  const position = getComputedStyle(el).position;
  return position === "absolute" || position === "fixed";
}

function isVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  // checkVisibility walks ancestors and respects opacity, which matters
  // because Tempest keeps hidden workspaces mounted behind opacity-0.
  if (typeof el.checkVisibility === "function") {
    return el.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
      contentVisibilityAuto: true,
    });
  }
  // WebKit before Safari 17.4 has no checkVisibility: walk ancestors.
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    const cs = getComputedStyle(cur);
    if (cs.display === "none") return false;
    if (cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (parseFloat(cs.opacity) === 0) return false;
  }
  return true;
}

function scanSubtree(root: Element) {
  if (isOverlayCandidate(root)) overlayCandidates.add(root);
  root.querySelectorAll("*").forEach((el) => {
    if (isOverlayCandidate(el)) overlayCandidates.add(el);
  });
}

function unscanSubtree(root: Element) {
  if (root instanceof HTMLElement) overlayCandidates.delete(root);
  root.querySelectorAll("*").forEach((el) => {
    if (el instanceof HTMLElement) overlayCandidates.delete(el);
  });
}

function scheduleNotify() {
  if (notifyScheduled) return;
  notifyScheduled = true;
  requestAnimationFrame(() => {
    notifyScheduled = false;
    listeners.forEach((fn) => fn());
  });
}

function ensureObserver() {
  if (observer || !document.body) return;
  scanSubtree(document.body);
  observer = new MutationObserver((mutations) => {
    let changed = false;
    for (const m of mutations) {
      if (m.type === "childList") {
        m.addedNodes.forEach((n) => {
          if (n instanceof Element) {
            scanSubtree(n);
            changed = true;
          }
        });
        m.removedNodes.forEach((n) => {
          if (n instanceof Element) {
            unscanSubtree(n);
            changed = true;
          }
        });
      } else if (m.type === "attributes" && m.target instanceof HTMLElement) {
        const el = m.target;
        const was = overlayCandidates.has(el);
        const now = isOverlayCandidate(el);
        if (was !== now) {
          if (now) overlayCandidates.add(el);
          else overlayCandidates.delete(el);
        }
        // Only a candidate's own class/style change is worth an immediate
        // recompute (it may have been shown, hidden or moved). Everything
        // else — xterm restyling on every keystroke, hover classes — is
        // left to the poll, so we don't force layout on every frame.
        if (was || now) changed = true;
      }
    }
    if (changed) scheduleNotify();
  });
  // MASK_ATTRIBUTE is deliberately not observed: we write it ourselves.
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "class", NO_MASK_ATTRIBUTE],
  });
}

// ---------------------------------------------------------------------------
// Per-webview mask computation
// ---------------------------------------------------------------------------

interface MaskEntry {
  el: HTMLElement;
  rect: Rect;
}

function hasVisibleBackground(el: HTMLElement): boolean {
  const bg = getComputedStyle(el).backgroundColor;
  if (!bg || bg === "transparent") return false;
  const m = bg.match(/^rgba?\(([^)]+)\)$/);
  if (!m) return true;
  const parts = m[1]!.split(/[,/\s]+/).filter(Boolean).map(parseFloat);
  if (parts.length === 4) return parts[3]! > 0;
  return true;
}

/**
 * Collect the elements under `el` that paint something. An element with its
 * own background is a self-contained overlay; a transparent wrapper (e.g. a
 * full-viewport click catcher around a palette) is descended into so only
 * the real popup is masked.
 */
function collectVisible(el: HTMLElement, out: MaskEntry[]) {
  if (!isVisible(el)) return;
  if (hasVisibleBackground(el)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      out.push({ el, rect: { x: r.x, y: r.y, width: r.width, height: r.height } });
    }
    return;
  }
  for (const child of el.children) {
    if (child instanceof HTMLElement) collectVisible(child, out);
  }
}

function computeMasks(webview: HTMLElement, view: Rect) {
  const entries: MaskEntry[] = [];
  let wantsPassthrough = false;

  for (const el of overlayCandidates) {
    if (entries.length >= RECT_LIMIT) break;
    if (!isVisible(el)) continue;
    // Ancestors wrap the webview rather than overlay it.
    if (el.contains(webview)) continue;

    const wr = el.getBoundingClientRect();
    const coversWebview =
      wr.x <= view.x + 0.5 &&
      wr.y <= view.y + 0.5 &&
      wr.x + wr.width >= view.x + view.width - 0.5 &&
      wr.y + wr.height >= view.y + view.height - 0.5;

    const collected: MaskEntry[] = [];
    if (coversWebview) {
      // A modal wrapper: masking it would hide the whole browser. Mask its
      // visible descendants instead and let clicks through to the host so
      // click-outside dismissal works.
      for (const child of el.children) {
        if (child instanceof HTMLElement) collectVisible(child, collected);
      }
    } else {
      collectVisible(el, collected);
    }

    const overlapping = collected.filter((e) => rectsOverlap(e.rect, view));
    if (coversWebview) {
      if (!wantsPassthrough) {
        const cs = getComputedStyle(el);
        // A covering element needs passthrough when it can receive clicks
        // itself (e.g., a modal backdrop for click-outside dismissal) or when
        // an interactive child needs host clicks (any interactive child under
        // a `fixed` host so outside-click dismissal works across panes, or an
        // overlapping interactive child under an `absolute` wrapper). An idle
        // or purely decorative pointer-events:none wrapper leaves the browser
        // clickable.
        const relevantChildren = cs.position === "fixed" ? collected : overlapping;
        if (
          cs.pointerEvents !== "none" ||
          relevantChildren.some((e) => getComputedStyle(e.el).pointerEvents !== "none")
        ) {
          wantsPassthrough = true;
        }
      }
    } else if (!wantsPassthrough && collected.length > 0) {
      // Interactive popover (dropdown, menu): its outside-click handler
      // listens on the host document, so a click on the browser has to
      // reach the host. That holds for a `fixed` popover anywhere on
      // screen (Tempest's menus are all `fixed`), and for an `absolute`
      // one only when it sits over this webview — absolutely positioned
      // layout elsewhere (xterm layers in a neighbouring pane) must not
      // make the browser unclickable. Decorative pointer-events:none
      // tooltips leave the browser interactive.
      const cs = getComputedStyle(el);
      if (
        cs.pointerEvents !== "none" &&
        (overlapping.length > 0 || cs.position === "fixed")
      ) {
        wantsPassthrough = true;
      }
    }
    entries.push(...overlapping);
  }

  return {
    entries: dropContained(entries.slice(0, RECT_LIMIT)),
    wantsPassthrough,
  };
}

function setToken(el: HTMLElement, token: string, on: boolean) {
  const tokens = new Set((el.getAttribute(MASK_ATTRIBUTE) ?? "").split(/\s+/).filter(Boolean));
  if (on) tokens.add(token);
  else tokens.delete(token);
  if (tokens.size === 0) el.removeAttribute(MASK_ATTRIBUTE);
  else el.setAttribute(MASK_ATTRIBUTE, [...tokens].join(" "));
}

const updaters = new WeakMap<AutoMaskWebview, () => void>();

/**
 * Test-only: drop the document-wide observer and caches so a later test
 * (or another DOM implementation) starts from a clean module state.
 */
export function resetAutoMaskForTests(): void {
  observer?.disconnect();
  observer = null;
  overlayCandidates.clear();
  listeners.clear();
  notifyScheduled = false;
}

/**
 * Re-evaluate masks and passthrough for an attached webview immediately.
 * Call after making a hidden webview visible so any mask changes that
 * occurred while it was 0×0 (and skipped by Electrobun) sync right away.
 */
export function syncAutoMask(webview: AutoMaskWebview): void {
  updaters.get(webview)?.();
}

/**
 * Start auto-masking `webview`. Its `masks` attribute must already contain
 * `maskSelectorFor(token)`. Returns a detach function.
 */
export function attachAutoMask(webview: AutoMaskWebview, token: string): () => void {
  let tagged = new Set<HTMLElement>();
  let signature = "";
  let wasHidden = false;

  const update = () => {
    const r = webview.getBoundingClientRect();
    const hidden = r.width === 0 && r.height === 0;
    // Whatever revealed the webview (BrowserPane, an ancestor leaving
    // display:none, a split growing from 0×0), the native side may still
    // hold the mask from before it was hidden: force one sync.
    if (wasHidden && !hidden) signature = "\0reveal";
    wasHidden = hidden;
    // Before upgrade webviewId is undefined and the methods don't exist.
    const ready = typeof webview.webviewId === "number";
    const { entries, wantsPassthrough } = hidden
      ? { entries: [] as MaskEntry[], wantsPassthrough: false }
      : computeMasks(webview, { x: r.x, y: r.y, width: r.width, height: r.height });

    const next = new Set(entries.map((e) => e.el));
    for (const el of tagged) if (!next.has(el)) setToken(el, token, false);
    for (const el of next) if (!tagged.has(el)) setToken(el, token, true);
    tagged = next;

    // Electrobun only re-sends masks when the webview's own rect changes,
    // so force a sync whenever the mask geometry does. Skip while hidden
    // (0×0 rect) or before native init (webviewId not a number): Electrobun's
    // OverlaySyncController drops 0×0 resizes, so advancing `signature`
    // while hidden would leave a stale mask on the native webview when it
    // becomes visible again at the same rect.
    if (!hidden && ready) {
      const nextSignature = JSON.stringify(entries.map((e) => e.rect));
      if (nextSignature !== signature) {
        try {
          webview.syncDimensions(true);
          signature = nextSignature;
        } catch {}
      }
    }

    // While hidden the pane owns passthrough; don't fight it. Otherwise
    // compare against the element's real state rather than a shadow flag:
    // togglePassthrough is a no-op until the native webview exists, and
    // BrowserPane resets passthrough itself whenever it shows the pane.
    if (
      !hidden &&
      ready &&
      (webview.passthroughEnabled ?? false) !== wantsPassthrough
    ) {
      try { webview.togglePassthrough(wantsPassthrough); } catch {}
    }
  };

  ensureObserver();
  listeners.add(update);
  updaters.set(webview, update);
  // Overlays can move or fade without a DOM mutation (animations, scroll).
  const timer = setInterval(update, POLL_INTERVAL_MS);
  // Catch reveals (0×0 → visible) before paint instead of on the next poll.
  const resizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(() => update()) : null;
  resizeObserver?.observe(webview);
  update();

  return () => {
    clearInterval(timer);
    resizeObserver?.disconnect();
    listeners.delete(update);
    updaters.delete(webview);
    for (const el of tagged) setToken(el, token, false);
    tagged.clear();
  };
}
