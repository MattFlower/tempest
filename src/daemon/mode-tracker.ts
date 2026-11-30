// Tracks the few terminal modes a program may have set earlier than the
// oldest byte still in a terminal's ring buffer. When a client replays a
// truncated ring into a fresh emulator, `preamble()` restores those modes
// first, so paste bracketing, mouse reporting, key encoding and the active
// screen match what the program believes.
//
// This is a scanner, not an emulator: it recognises `CSI ? Pm h|l` (DEC
// private modes) and the kitty keyboard `CSI > Pn u` / `CSI < Pn u`
// push/pop, and ignores everything else.

const TRACKED_MODES = new Set([
  1, // application cursor keys
  25, // cursor visible
  47, 1047, 1049, // alternate screen
  1000, 1002, 1003, // mouse tracking
  1004, // focus events
  1005, 1006, 1015, 1016, // mouse encodings
  2004, // bracketed paste
]);

/** Modes whose power-on state is "set"; every other tracked mode starts reset. */
const DEFAULT_SET = new Set([25]);

const ALT_SCREEN_MODES = [47, 1047, 1049];

const ESC = 0x1b;
/** Longest sequence worth carrying across a chunk boundary. */
const MAX_PENDING = 64;

export class ModeTracker {
  /** Explicit state for modes that have been touched. */
  private modes = new Map<number, boolean>();
  private kittyStack: number[] = [];
  /** Tail of the previous chunk that may be the start of a sequence. */
  private pending: number[] = [];

  feed(data: Uint8Array): void {
    let i = 0;
    const n = data.byteLength;

    if (this.pending.length > 0) {
      // Finish a sequence that started in an earlier chunk.
      while (i < n) {
        const byte = data[i++]!;
        this.pending.push(byte);
        if (this.pending.length === 2 && byte !== 0x5b) {
          this.pending = [];
          // Not a CSI; rescan this byte in case it starts a new sequence.
          i--;
          break;
        }
        if (this.pending.length > 2 && byte >= 0x40 && byte <= 0x7e) {
          this.applyCsi(this.pending, 2, this.pending.length - 1);
          this.pending = [];
          break;
        }
        if (this.pending.length > MAX_PENDING) {
          this.pending = [];
          break;
        }
      }
    }

    while (i < n) {
      const start = data.indexOf(ESC, i);
      if (start < 0) return;
      if (start + 1 >= n) {
        this.pending = [ESC];
        return;
      }
      if (data[start + 1] !== 0x5b) {
        i = start + 1;
        continue;
      }
      // CSI: parameter and intermediate bytes, then a final byte 0x40-0x7e.
      let end = start + 2;
      while (end < n && (data[end]! < 0x40 || data[end]! > 0x7e) && end - start <= MAX_PENDING) {
        end++;
      }
      if (end >= n) {
        this.pending = Array.from(data.subarray(start, n));
        return;
      }
      if (end - start <= MAX_PENDING) this.applyCsi(data, start + 2, end);
      i = end + 1;
    }
  }

  /** `bytes[from..finalIndex)` are the parameters; `bytes[finalIndex]` is the final byte. */
  private applyCsi(bytes: ArrayLike<number>, from: number, finalIndex: number): void {
    const final = bytes[finalIndex]!;
    const prefix = bytes[from];
    if (prefix === 0x3f && (final === 0x68 || final === 0x6c)) {
      // CSI ? Pm h / l
      const set = final === 0x68;
      for (const mode of parseParams(bytes, from + 1, finalIndex)) {
        if (TRACKED_MODES.has(mode)) this.modes.set(mode, set);
      }
    } else if (final === 0x75 && prefix === 0x3e) {
      // CSI > flags u: push kitty keyboard flags
      this.kittyStack.push(parseParams(bytes, from + 1, finalIndex)[0] ?? 0);
      if (this.kittyStack.length > 16) this.kittyStack.shift();
    } else if (final === 0x75 && prefix === 0x3c) {
      // CSI < n u: pop n entries (default 1)
      const count = parseParams(bytes, from + 1, finalIndex)[0] || 1;
      this.kittyStack.splice(Math.max(0, this.kittyStack.length - count));
    }
  }

  get altScreen(): boolean {
    return ALT_SCREEN_MODES.some((mode) => this.modes.get(mode) === true);
  }

  /** Escape sequences that bring a freshly reset emulator to the tracked state. */
  preamble(): Uint8Array {
    let out = "";
    // Enter the alternate screen first so later output lands on it.
    for (const mode of ALT_SCREEN_MODES) {
      if (this.modes.get(mode) === true) out += `\x1b[?${mode}h`;
    }
    for (const [mode, set] of this.modes) {
      if (ALT_SCREEN_MODES.includes(mode)) continue;
      if (set !== DEFAULT_SET.has(mode)) out += `\x1b[?${mode}${set ? "h" : "l"}`;
    }
    for (const flags of this.kittyStack) out += `\x1b[>${flags}u`;
    return new TextEncoder().encode(out);
  }
}

function parseParams(bytes: ArrayLike<number>, from: number, to: number): number[] {
  const params: number[] = [];
  let current = -1;
  for (let i = from; i < to; i++) {
    const byte = bytes[i]!;
    if (byte >= 0x30 && byte <= 0x39) {
      current = (current < 0 ? 0 : current) * 10 + (byte - 0x30);
    } else if (byte === 0x3b) {
      params.push(current < 0 ? 0 : current);
      current = -1;
    } else {
      // Sub-parameters or intermediates: not a sequence we track.
      return [];
    }
  }
  if (current >= 0) params.push(current);
  return params;
}
