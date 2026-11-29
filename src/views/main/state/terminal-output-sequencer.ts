// ============================================================
// Sequence-ordered output buffer for terminal RPC frames.
// Electrobun's async encrypted WebSocket can deliver RPC messages
// out of order; this buffers and replays them in sequence and
// coordinates prestarted-PTY attach replay without losing frames.
// ============================================================

export type TerminalOutputHandler = (id: string, data: string) => void;

// If a sequence number is missed (e.g. message lost while app was backgrounded),
// waiting forever would deadlock all output for that terminal. After this many
// out-of-order messages queue up, skip ahead to unblock.
export const SEQ_GAP_THRESHOLD = 10;

export class TerminalOutputSequencer {
  private readonly nextExpectedSeq = new Map<string, number>();
  private readonly pendingOutputs = new Map<string, Map<number, string>>();
  // Terminals currently attaching to a backend-started PTY hold incoming live
  // frames until the replay snapshot + seq watermark arrive.
  private readonly heldTerminals = new Set<string>();
  private handler: TerminalOutputHandler | null = null;

  setHandler(handler: TerminalOutputHandler | null): void {
    this.handler = handler;
  }

  hold(id: string): void {
    this.heldTerminals.add(id);
  }

  isHeld(id: string): boolean {
    return this.heldTerminals.has(id);
  }

  /**
   * Release a held terminal after a replay snapshot covering `1..replayUpToSeq`
   * has been written, flushing any contiguous buffered live frames after it.
   */
  release(id: string, replayUpToSeq: number): void {
    this.heldTerminals.delete(id);
    const pending = this.pendingOutputs.get(id);
    if (pending) {
      for (const seq of pending.keys()) {
        if (seq <= replayUpToSeq) pending.delete(seq);
      }
    }
    let next = replayUpToSeq + 1;
    if (pending) {
      while (pending.has(next)) {
        this.handler?.(id, pending.get(next)!);
        pending.delete(next);
        next++;
      }
      if (pending.size === 0) this.pendingOutputs.delete(id);
    }
    this.nextExpectedSeq.set(id, next);
  }

  /**
   * Cancel an active hold WITHOUT resetting `nextExpectedSeq`.
   * Used when a terminal tab unmounts while moving between panes (its PTY is
   * still alive at seq N) or when an attach attempt fails/aborts.
   */
  cancelHold(id: string): void {
    if (!this.heldTerminals.delete(id)) return;
    const pending = this.pendingOutputs.get(id);
    if (!pending || pending.size === 0) return;

    const expected = this.nextExpectedSeq.get(id);
    if (expected === undefined) {
      // No watermark was ever established; flush buffered frames in order.
      const sorted = Array.from(pending.keys()).sort((a, b) => a - b);
      for (const seq of sorted) {
        this.handler?.(id, pending.get(seq)!);
      }
      this.pendingOutputs.delete(id);
      if (sorted.length > 0) {
        this.nextExpectedSeq.set(id, sorted[sorted.length - 1]! + 1);
      }
      return;
    }

    let next = expected;
    while (pending.has(next)) {
      this.handler?.(id, pending.get(next)!);
      pending.delete(next);
      next++;
    }
    this.nextExpectedSeq.set(id, next);
    if (pending.size === 0) this.pendingOutputs.delete(id);
  }

  /**
   * Drop all sequencing state for a terminal that has permanently closed.
   */
  clear(id: string): void {
    this.heldTerminals.delete(id);
    this.pendingOutputs.delete(id);
    this.nextExpectedSeq.delete(id);
  }

  process(id: string, data: string, seq: number): void {
    if (this.heldTerminals.has(id)) {
      let pending = this.pendingOutputs.get(id);
      if (!pending) {
        pending = new Map();
        this.pendingOutputs.set(id, pending);
      }
      pending.set(seq, data);
      return;
    }

    const expected = this.nextExpectedSeq.get(id) ?? 1;

    if (seq === expected) {
      this.handler?.(id, data);
      let next = seq + 1;

      const pending = this.pendingOutputs.get(id);
      if (pending) {
        while (pending.has(next)) {
          this.handler?.(id, pending.get(next)!);
          pending.delete(next);
          next++;
        }
        if (pending.size === 0) this.pendingOutputs.delete(id);
      }
      this.nextExpectedSeq.set(id, next);
    } else if (seq > expected) {
      let pending = this.pendingOutputs.get(id);
      if (!pending) {
        pending = new Map();
        this.pendingOutputs.set(id, pending);
      }
      pending.set(seq, data);

      // If too many messages are buffered, a sequence number was likely lost.
      // Flush everything we have in order starting from the lowest buffered seq.
      if (pending.size >= SEQ_GAP_THRESHOLD) {
        console.warn(
          `[rpc] Terminal ${id}: seq gap detected (expected ${expected}, have ${pending.size} buffered). Flushing.`,
        );
        const sorted = Array.from(pending.keys()).sort((a, b) => a - b);
        for (const s of sorted) {
          this.handler?.(id, pending.get(s)!);
        }
        this.pendingOutputs.delete(id);
        if (sorted.length > 0) {
          this.nextExpectedSeq.set(id, sorted[sorted.length - 1]! + 1);
        }
      }
    }
  }

  /** Exposed for diagnostics/tests. */
  getNextExpectedSeq(id: string): number | undefined {
    return this.nextExpectedSeq.get(id);
  }
}
