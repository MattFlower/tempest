import { describe, expect, test } from "bun:test";
import {
  FRAME_INPUT,
  FRAME_JSON,
  FRAME_OUTPUT,
  FRAME_REPLAY,
  FrameDecoder,
  FrameWriter,
  encodeInputFrame,
  encodeJsonFrame,
  encodeOutputFrame,
  encodeReplayFrame,
} from "./protocol";

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

describe("daemon protocol framing", () => {
  test("round-trips every frame type", () => {
    const bytes = new Uint8Array([0, 1, 2, 255, 27, 91]);
    const decoder = new FrameDecoder();
    const frames = decoder.push(
      concat(
        encodeJsonFrame({ t: "req", rid: 7, op: "list" }),
        encodeOutputFrame("term-é", 42, bytes),
        encodeInputFrame("term-1", bytes),
        encodeReplayFrame(9, 41, bytes),
      ),
    );

    expect(frames).toHaveLength(4);
    expect(frames[0]).toEqual({ type: FRAME_JSON, message: { t: "req", rid: 7, op: "list" } });
    expect(frames[1]).toEqual({ type: FRAME_OUTPUT, id: "term-é", seq: 42, data: bytes });
    expect(frames[2]).toEqual({ type: FRAME_INPUT, id: "term-1", data: bytes });
    expect(frames[3]).toEqual({ type: FRAME_REPLAY, rid: 9, seq: 41, data: bytes });
  });

  test("reassembles frames split at arbitrary byte boundaries", () => {
    const stream = concat(
      encodeOutputFrame("a", 1, new TextEncoder().encode("hello")),
      encodeJsonFrame({ t: "ev", ev: "exit", id: "a", code: 3 }),
      encodeOutputFrame("b", 2, new Uint8Array(0)),
    );
    for (let step = 1; step <= 7; step++) {
      const decoder = new FrameDecoder();
      const frames = [];
      for (let i = 0; i < stream.byteLength; i += step) {
        frames.push(...decoder.push(stream.subarray(i, i + step)));
      }
      expect(frames).toHaveLength(3);
      expect(frames[0]).toMatchObject({ type: FRAME_OUTPUT, id: "a", seq: 1 });
      expect(frames[1]).toMatchObject({ type: FRAME_JSON, message: { ev: "exit", code: 3 } });
      expect(frames[2]).toMatchObject({ type: FRAME_OUTPUT, id: "b", seq: 2 });
    }
  });

  test("decoded payloads do not alias the receive buffer", () => {
    const stream = encodeOutputFrame("a", 1, new Uint8Array([1, 2, 3]));
    const decoder = new FrameDecoder();
    const [frame] = decoder.push(stream);
    stream.fill(0);
    expect(frame).toMatchObject({ data: new Uint8Array([1, 2, 3]) });
  });

  test("skips unknown frame types and rejects impossible lengths", () => {
    const unknown = new Uint8Array([0, 0, 0, 2, 200, 1]);
    const decoder = new FrameDecoder();
    const frames = decoder.push(concat(unknown, encodeJsonFrame({ t: "req", op: "list" })));
    expect(frames).toHaveLength(1);

    expect(() => new FrameDecoder().push(new Uint8Array([0xff, 0xff, 0xff, 0xff, 1]))).toThrow();
    expect(() => new FrameDecoder().push(new Uint8Array([0, 0, 0, 0]))).toThrow();
  });
});

describe("FrameWriter", () => {
  test("queues what the socket does not accept and sends it in order on drain", () => {
    const sent: number[] = [];
    let capacity = 3;
    const socket = {
      write(data: Uint8Array): number {
        const n = Math.min(capacity, data.byteLength);
        for (let i = 0; i < n; i++) sent.push(data[i]!);
        capacity -= n;
        return n;
      },
    };
    const writer = new FrameWriter(socket);
    writer.send(new Uint8Array([1, 2, 3, 4, 5]));
    writer.send(new Uint8Array([6, 7]));
    expect(sent).toEqual([1, 2, 3]);
    expect(writer.backlog).toBe(4);

    capacity = 3;
    writer.drain();
    expect(sent).toEqual([1, 2, 3, 4, 5, 6]);
    expect(writer.backlog).toBe(1);

    capacity = 10;
    writer.drain();
    expect(sent).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(writer.backlog).toBe(0);
  });
});
