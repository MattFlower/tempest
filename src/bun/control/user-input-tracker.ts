// ============================================================
// Tracks whether a human is actively typing or has an unsent
// draft in a terminal's prompt box, using raw xterm `onData`
// input chunks. Ignores terminal protocol responses (focus,
// mouse, DA, cursor position, OSC) so clicking or scrolling a
// terminal never falsely marks a prompt dirty.
// ============================================================

export interface TerminalInputState {
  draftDirty: boolean;
  draftChars: number;
  cursorMoved: boolean;
  inBracketedPaste: boolean;
  pendingPasteMarker: string;
  lastKeystrokeAt: number;
}

export const DEFAULT_USER_TYPING_GRACE_MS = 3_000;

const PASTE_OPEN = "\x1b[200~";
const PASTE_CLOSE = "\x1b[201~";

// Shift+Enter / Alt+Enter / Kitty CSI-u modified Enter (inserts newline in draft, does NOT submit).
const MODIFIED_ENTER_RE = /\x1b\[13;\d+u|\x1b\[27;\d+;13~|\x1b\r/g;
// History recall keys (Up / Down) can populate a previously empty prompt with recalled text.
const HISTORY_UP_RE = /\x1b\[A|\x1bOA/g;
const HISTORY_DOWN_RE = /\x1b\[B|\x1bOB/g;
// Horizontal / line cursor navigation keys (mark cursorMoved when drafting).
const CURSOR_NAV_RE = /\x1b\[[CDHF]|\x1b\[[1-8]~|\x1bO[CDHF]|\x1b\[1;\d+[ABCDHF]/g;
// Terminal protocol sequences that are NOT user typing:
// OSC (e.g. color reports), DCS/APC/PM, CSI (focus \x1b[I/\x1b[O, SGR mouse \x1b[<...M, DA, CPR),
// X10/UTF-8 mouse (\x1b[M + 3 chars), SS3, and lone ESC.
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DCS_ETC_RE = /\x1b[PX^_][^\x1b]*\x1b\\/g;
const X10_MOUSE_RE = /\x1b\[M[\s\S]{3}/g;
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const SS3_RE = /\x1bO[\x20-\x7e]/g;

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function countGraphemes(text: string): number {
  if (!text) return 0;
  if (!graphemeSegmenter) return Array.from(text).length;
  let count = 0;
  for (const _ of graphemeSegmenter.segment(text)) {
    count++;
  }
  return count;
}

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (!graphemeSegmenter) return Array.from(text);
  const out: string[] = [];
  for (const seg of graphemeSegmenter.segment(text)) {
    out.push(seg.segment);
  }
  return out;
}

/**
 * If `text` ends with a strict non-empty prefix of `marker` (e.g. `"\x1b"` or
 * `"\x1b[20"` before `"0~"` arrives in the next chunk), return its length.
 */
function trailingMarkerPrefixLength(text: string, marker: string): number {
  const maxLen = Math.min(text.length, marker.length - 1);
  for (let len = maxLen; len >= 1; len--) {
    if (text.endsWith(marker.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

export class UserInputTracker {
  private readonly states = new Map<string, TerminalInputState>();
  private readonly graceMs: number;
  private readonly now: () => number;

  constructor(options: { graceMs?: number; now?: () => number } = {}) {
    this.graceMs = options.graceMs ?? DEFAULT_USER_TYPING_GRACE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Process a raw chunk sent from a human's terminal (`writeToTerminal`).
   * Returns `{ clearedDraft: true }` if a previously dirty draft was just
   * submitted, cleared, or backspaced to empty (so callers can schedule a
   * deferred queue flush).
   */
  recordInput(terminalId: string, data: string): { clearedDraft: boolean; state: TerminalInputState } {
    let state = this.states.get(terminalId);
    if (!state) {
      state = {
        draftDirty: false,
        draftChars: 0,
        cursorMoved: false,
        inBracketedPaste: false,
        pendingPasteMarker: "",
        lastKeystrokeAt: 0,
      };
      this.states.set(terminalId, state);
    }

    if (!data) {
      return { clearedDraft: false, state };
    }

    const now = this.now();
    const wasDirty = state.draftDirty;

    // Stream bracketed paste across arbitrary chunk/WS frame boundaries (including
    // offset-1 splits like `"\x1b"` + `"[200~..."`). If a buffered lone `"\x1b"`
    // from a prior chunk does NOT continue as a bracketed paste opener or CSI/SS3
    // sequence (e.g. user pressed standalone Escape, then later pressed Enter),
    // drop the stale ESC so it isn't fused with `\r` into Alt+Enter (`\x1b\r`).
    let chunk: string;
    if (state.pendingPasteMarker) {
      const carried = state.pendingPasteMarker;
      state.pendingPasteMarker = "";
      if (
        !state.inBracketedPaste &&
        carried === "\x1b" &&
        !data.startsWith("[") &&
        !data.startsWith("O")
      ) {
        chunk = data;
      } else {
        chunk = carried + data;
      }
    } else {
      chunk = data;
    }

    let nonPasteParts = "";

    while (chunk.length > 0) {
      if (state.inBracketedPaste) {
        const closeIdx = chunk.indexOf(PASTE_CLOSE);
        if (closeIdx === -1) {
          const prefixLen = trailingMarkerPrefixLength(chunk, PASTE_CLOSE);
          const body = prefixLen > 0 ? chunk.slice(0, -prefixLen) : chunk;
          if (prefixLen > 0) {
            state.pendingPasteMarker = chunk.slice(-prefixLen);
          }
          this.consumeBracketedPasteBody(state, body, now);
          chunk = "";
        } else {
          this.consumeBracketedPasteBody(state, chunk.slice(0, closeIdx), now);
          state.inBracketedPaste = false;
          chunk = chunk.slice(closeIdx + PASTE_CLOSE.length);
        }
      } else {
        const openIdx = chunk.indexOf(PASTE_OPEN);
        if (openIdx === -1) {
          const prefixLen = trailingMarkerPrefixLength(chunk, PASTE_OPEN);
          if (prefixLen > 0) {
            nonPasteParts += chunk.slice(0, -prefixLen);
            state.pendingPasteMarker = chunk.slice(-prefixLen);
          } else {
            nonPasteParts += chunk;
          }
          chunk = "";
        } else {
          nonPasteParts += chunk.slice(0, openIdx);
          state.inBracketedPaste = true;
          state.draftDirty = true;
          state.lastKeystrokeAt = now;
          chunk = chunk.slice(openIdx + PASTE_OPEN.length);
        }
      }
    }

    let remaining = nonPasteParts;

    // Modified Enter (Shift+Enter / Alt+Enter) adds to the draft without submitting.
    const afterModEnter = remaining.replace(MODIFIED_ENTER_RE, "");
    if (afterModEnter !== remaining) {
      state.draftChars += 1;
      state.draftDirty = true;
      state.lastKeystrokeAt = now;
      remaining = afterModEnter;
    }

    // Up arrow can recall a previously submitted prompt even when the input box
    // was empty, so treat it conservatively as a dirty draft until submitted/cleared.
    const afterUp = remaining.replace(HISTORY_UP_RE, "");
    if (afterUp !== remaining) {
      state.draftDirty = true;
      state.draftChars = Math.max(state.draftChars, 1);
      state.cursorMoved = true;
      state.lastKeystrokeAt = now;
      remaining = afterUp;
    }

    // Down arrow refreshes typing activity when already drafting (might be browsing history).
    const afterDown = remaining.replace(HISTORY_DOWN_RE, "");
    if (afterDown !== remaining) {
      if (state.draftDirty) {
        state.cursorMoved = true;
        state.lastKeystrokeAt = now;
      }
      remaining = afterDown;
    }

    // Cursor navigation keys refresh lastKeystrokeAt and mark cursorMoved only if drafting.
    const afterCursorNav = remaining.replace(CURSOR_NAV_RE, "");
    if (afterCursorNav !== remaining) {
      if (state.draftDirty) {
        state.cursorMoved = true;
        state.lastKeystrokeAt = now;
      }
      remaining = afterCursorNav;
    }

    // Strip non-typing terminal protocol sequences (focus, mouse, DA, OSC, CSI).
    remaining = remaining
      .replace(OSC_RE, "")
      .replace(DCS_ETC_RE, "")
      .replace(X10_MOUSE_RE, "")
      .replace(CSI_RE, "")
      .replace(SS3_RE, "")
      .replace(/\x1b/g, "");

    for (const grapheme of splitGraphemes(remaining)) {
      if (grapheme.length === 1) {
        const code = grapheme.charCodeAt(0);
        if (code === 0x0d || code === 0x0a) {
          // Enter: submits the prompt.
          state.draftDirty = false;
          state.draftChars = 0;
          state.cursorMoved = false;
          state.lastKeystrokeAt = now;
          continue;
        }
        if (code === 0x03) {
          // Ctrl-C: cancels/clears the prompt.
          state.draftDirty = false;
          state.draftChars = 0;
          state.cursorMoved = false;
          state.lastKeystrokeAt = now;
          continue;
        }
        if (code === 0x15) {
          // Ctrl-U kills from cursor to start of line. Safe to treat as empty only
          // if the user hasn't moved the cursor back into the middle of the draft.
          if (!state.cursorMoved) {
            state.draftDirty = false;
            state.draftChars = 0;
          }
          state.lastKeystrokeAt = now;
          continue;
        }
        if (code === 0x04) {
          // Ctrl-D deletes forward under the cursor; at end-of-line on a non-empty
          // prompt (even a 1-char prompt), it is a no-op and leaves the draft intact.
          // Never clear `draftDirty` on Ctrl-D.
          if (state.draftDirty) {
            state.cursorMoved = true;
            state.lastKeystrokeAt = now;
          }
          continue;
        }
        if (code === 0x7f || code === 0x08) {
          // Backspace / BS
          if (state.draftChars > 0) {
            state.draftChars -= 1;
            if (state.draftChars === 0 && !state.cursorMoved) {
              state.draftDirty = false;
            }
            state.lastKeystrokeAt = now;
          }
          continue;
        }
        if (code === 0x17) {
          // Ctrl-W (delete word): conservatively keep draft dirty unless explicitly cleared.
          if (state.draftChars > 0) {
            state.draftChars = Math.max(1, state.draftChars - 1);
            state.lastKeystrokeAt = now;
          }
          continue;
        }
        if (code === 0x01 || code === 0x05 || code === 0x02 || code === 0x06) {
          // Readline cursor-movement chords (Ctrl-A/E/B/F)
          if (state.draftDirty) {
            state.cursorMoved = true;
            state.lastKeystrokeAt = now;
          }
          continue;
        }
        if (code < 0x20 || code === 0x7f) {
          continue;
        }
      }

      // Printable grapheme (ASCII or multi-codepoint Unicode / emoji)
      state.draftChars += 1;
      state.draftDirty = true;
      state.lastKeystrokeAt = now;
    }

    return { clearedDraft: wasDirty && !state.draftDirty, state };
  }

  private consumeBracketedPasteBody(state: TerminalInputState, body: string, now: number): void {
    const printable = body.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    const count = countGraphemes(printable);
    if (count > 0) {
      state.draftChars += count;
      state.draftDirty = true;
      state.lastKeystrokeAt = now;
    }
  }

  /** Clear draft state when the agent's hook confirms a prompt was submitted (`user_prompt`). */
  markPromptSubmitted(terminalId: string): void {
    const state = this.states.get(terminalId);
    if (!state) return;
    state.draftDirty = false;
    state.draftChars = 0;
    state.cursorMoved = false;
    state.inBracketedPaste = false;
    state.pendingPasteMarker = "";
  }

  /** True only if the user currently has an explicit unsent draft (excludes post-clear grace). */
  hasDirtyDraft(terminalId: string): boolean {
    return this.states.get(terminalId)?.draftDirty === true;
  }

  /** True if the user currently has an unsent draft OR typed within `graceMs`. */
  isActivelyTyping(terminalId: string): boolean {
    const state = this.states.get(terminalId);
    if (!state) return false;
    if (state.draftDirty) return true;
    if (state.lastKeystrokeAt > 0 && this.graceMs > 0) {
      return this.now() - state.lastKeystrokeAt < this.graceMs;
    }
    return false;
  }

  /**
   * Remaining milliseconds until the post-keystroke grace window expires:
   * - `0` if ready to deliver now
   * - positive number if in the post-keystroke quiet window
   * - `null` if the user has an explicit unsent draft (never auto-expires;
   *   users can submit/clear or use the banner's Deliver now / Dismiss actions)
   */
  remainingGraceMs(terminalId: string): number | null {
    const state = this.states.get(terminalId);
    if (!state) return 0;
    if (state.draftDirty) return null;
    if (state.lastKeystrokeAt <= 0 || this.graceMs <= 0) return 0;
    const elapsed = this.now() - state.lastKeystrokeAt;
    return elapsed >= this.graceMs ? 0 : this.graceMs - elapsed;
  }

  delete(terminalId: string): void {
    this.states.delete(terminalId);
  }

  clear(): void {
    this.states.clear();
  }
}
