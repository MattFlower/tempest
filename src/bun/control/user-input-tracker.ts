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
  lastKeystrokeAt: number;
}

export const DEFAULT_USER_TYPING_GRACE_MS = 3_000;

// Shift+Enter / Alt+Enter / Kitty CSI-u modified Enter (inserts newline in draft, does NOT submit).
const MODIFIED_ENTER_RE = /\x1b\[13;\d+u|\x1b\[27;\d+;13~|\x1b\r/g;
// Cursor navigation / edit keys (keep typing timer fresh only if already drafting).
const NAV_KEY_RE = /\x1b\[[ABCDHF]|\x1b\[[1-8]~|\x1bO[ABCDHF]/g;
// Terminal protocol sequences that are NOT user typing:
// OSC (e.g. color reports), DCS/APC/PM, CSI (focus \x1b[I/\x1b[O, SGR mouse \x1b[<...M, DA, CPR),
// X10 mouse (\x1b[M + 3 bytes), SS3, and lone ESC.
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DCS_ETC_RE = /\x1b[PX^_][^\x1b]*\x1b\\/g;
const X10_MOUSE_RE = /\x1b\[M[\x00-\xff]{3}/g;
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const SS3_RE = /\x1bO[\x20-\x7e]/g;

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
      state = { draftDirty: false, draftChars: 0, lastKeystrokeAt: 0 };
      this.states.set(terminalId, state);
    }

    if (!data) {
      return { clearedDraft: false, state };
    }

    const wasDirty = state.draftDirty;
    const now = this.now();

    // Handle bracketed paste (\x1b[200~ ... \x1b[201~): newlines inside paste
    // add to the draft instead of submitting.
    let remaining = data;
    const pasteMatch = remaining.match(/\x1b\[200~([\s\S]*?)\x1b\[201~/g);
    if (pasteMatch) {
      for (const block of pasteMatch) {
        const inner = block.slice(6, -6);
        const printable = inner.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
        if (printable.length > 0) {
          state.draftChars += printable.length;
          state.draftDirty = true;
          state.lastKeystrokeAt = now;
        }
      }
      remaining = remaining.replace(/\x1b\[200~[\s\S]*?\x1b\[201~/g, "");
    }

    // Modified Enter (Shift+Enter / Alt+Enter) adds to the draft without submitting.
    if (MODIFIED_ENTER_RE.test(remaining)) {
      state.draftChars += 1;
      state.draftDirty = true;
      state.lastKeystrokeAt = now;
      remaining = remaining.replace(MODIFIED_ENTER_RE, "");
    }

    // Navigation keys refresh lastKeystrokeAt only if the user already has a draft.
    if (NAV_KEY_RE.test(remaining)) {
      if (state.draftDirty) {
        state.lastKeystrokeAt = now;
      }
      remaining = remaining.replace(NAV_KEY_RE, "");
    }

    // Strip non-typing terminal protocol sequences (focus, mouse, DA, OSC, CSI).
    remaining = remaining
      .replace(OSC_RE, "")
      .replace(DCS_ETC_RE, "")
      .replace(X10_MOUSE_RE, "")
      .replace(CSI_RE, "")
      .replace(SS3_RE, "")
      .replace(/\x1b/g, "");

    for (let i = 0; i < remaining.length; i++) {
      const code = remaining.charCodeAt(i);
      if (code === 0x0d || code === 0x0a) {
        // Enter: submits the prompt.
        state.draftDirty = false;
        state.draftChars = 0;
        state.lastKeystrokeAt = now;
      } else if (code === 0x03 || code === 0x15 || code === 0x04) {
        // Ctrl-C, Ctrl-U, Ctrl-D: cancels/clears the prompt.
        state.draftDirty = false;
        state.draftChars = 0;
        state.lastKeystrokeAt = now;
      } else if (code === 0x7f || code === 0x08) {
        // Backspace / BS
        if (state.draftChars > 0) {
          state.draftChars -= 1;
          if (state.draftChars === 0) {
            state.draftDirty = false;
          }
          state.lastKeystrokeAt = now;
        }
      } else if (code === 0x17) {
        // Ctrl-W (delete word): conservatively treat as editing the draft.
        if (state.draftChars > 0) {
          state.draftChars = Math.max(0, state.draftChars - 1);
          state.lastKeystrokeAt = now;
        }
      } else if (code >= 0x20 && code !== 0x7f) {
        // Printable character
        state.draftChars += 1;
        state.draftDirty = true;
        state.lastKeystrokeAt = now;
      }
    }

    return { clearedDraft: wasDirty && !state.draftDirty, state };
  }

  /** Clear draft state when the agent's hook confirms a prompt was submitted (`user_prompt`). */
  markPromptSubmitted(terminalId: string): void {
    const state = this.states.get(terminalId);
    if (!state) return;
    state.draftDirty = false;
    state.draftChars = 0;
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

  /** Remaining milliseconds until the typing grace window expires (0 if ready, null if draft is dirty). */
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
