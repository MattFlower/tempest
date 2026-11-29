import { describe, expect, it } from "bun:test";
import { SEQ_GAP_THRESHOLD, TerminalOutputSequencer } from "./terminal-output-sequencer";

describe("TerminalOutputSequencer", () => {
  it("delivers in-order frames and reorders out-of-order frames", () => {
    const seq = new TerminalOutputSequencer();
    const received: string[] = [];
    seq.setHandler((_id, data) => received.push(data));

    seq.process("t1", "frame-1", 1);
    seq.process("t1", "frame-3", 3);
    seq.process("t1", "frame-2", 2);

    expect(received).toEqual(["frame-1", "frame-2", "frame-3"]);
    expect(seq.getNextExpectedSeq("t1")).toBe(4);
  });

  it("holds live frames during prestarted attach and replays only frames after watermark", () => {
    const seq = new TerminalOutputSequencer();
    const received: string[] = [];
    seq.setHandler((_id, data) => received.push(data));

    seq.hold("t1");
    seq.process("t1", "dup-2", 2);
    seq.process("t1", "live-4", 4);
    seq.process("t1", "live-3", 3);
    expect(received).toEqual([]);

    // Replay snapshot covered seq 1..2; release should drop seq 2 and flush 3, 4 in order.
    seq.release("t1", 2);
    expect(received).toEqual(["live-3", "live-4"]);
    expect(seq.getNextExpectedSeq("t1")).toBe(5);

    seq.process("t1", "live-5", 5);
    expect(received).toEqual(["live-3", "live-4", "live-5"]);
  });

  it("preserves nextExpectedSeq on cancelHold when a tab moves between panes (no output stall)", () => {
    const seq = new TerminalOutputSequencer();
    const received: string[] = [];
    seq.setHandler((_id, data) => received.push(data));

    // Normal terminal has processed frames 1..5
    for (let i = 1; i <= 5; i++) {
      seq.process("t1", `f${i}`, i);
    }
    expect(received).toEqual(["f1", "f2", "f3", "f4", "f5"]);
    expect(seq.getNextExpectedSeq("t1")).toBe(6);

    // Tab unmounts during a pane move -> cancelHold must NOT reset watermark to 1.
    seq.cancelHold("t1");
    expect(seq.getNextExpectedSeq("t1")).toBe(6);

    // Next frame from the still-alive PTY (seq 6) delivers immediately without stalling.
    seq.process("t1", "f6", 6);
    expect(received).toEqual(["f1", "f2", "f3", "f4", "f5", "f6"]);
  });

  it("buffers in-flight frames while held across a pane move and flushes after reattach replay", () => {
    const seq = new TerminalOutputSequencer();
    const received: string[] = [];
    seq.setHandler((_id, data) => received.push(data));

    seq.process("t1", "f1", 1);
    seq.process("t1", "f2", 2);
    expect(received).toEqual(["f1", "f2"]);

    // Old pane unmounts for a move: hold output and detach handler.
    seq.hold("t1");
    expect(seq.isHeld("t1")).toBe(true);
    seq.setHandler(null);

    // Frames 3 and 4 arrive while unmounted — buffered, NOT dropped.
    seq.process("t1", "f3", 3);
    seq.process("t1", "f4", 4);
    expect(seq.getNextExpectedSeq("t1")).toBe(3);

    // New pane mounts, re-registers handler, replays up to seq 3, and releases.
    const remounted: string[] = [];
    seq.setHandler((_id, data) => remounted.push(data));
    seq.release("t1", 3);

    expect(seq.isHeld("t1")).toBe(false);
    expect(remounted).toEqual(["f4"]);
    seq.process("t1", "f5", 5);
    expect(remounted).toEqual(["f4", "f5"]);
  });

  it("clears all state when a terminal permanently closes", () => {
    const seq = new TerminalOutputSequencer();
    const received: string[] = [];
    seq.setHandler((_id, data) => received.push(data));

    seq.process("t1", "f1", 1);
    seq.clear("t1");
    expect(seq.getNextExpectedSeq("t1")).toBeUndefined();

    // Fresh terminal reusing the same ID starts cleanly at seq 1.
    seq.process("t1", "fresh-1", 1);
    expect(received).toEqual(["f1", "fresh-1"]);
  });

  it("flushes buffered frames after SEQ_GAP_THRESHOLD when a frame is permanently lost", () => {
    const seq = new TerminalOutputSequencer();
    const received: string[] = [];
    seq.setHandler((_id, data) => received.push(data));

    // Drop seq 1; send seq 2..(SEQ_GAP_THRESHOLD + 1)
    for (let i = 2; i <= SEQ_GAP_THRESHOLD + 1; i++) {
      seq.process("t1", `f${i}`, i);
    }
    expect(received).toHaveLength(SEQ_GAP_THRESHOLD);
    expect(received[0]).toBe("f2");
    expect(received[received.length - 1]).toBe(`f${SEQ_GAP_THRESHOLD + 1}`);
    expect(seq.getNextExpectedSeq("t1")).toBe(SEQ_GAP_THRESHOLD + 2);
  });
});
