// Wire protocol between the Tempest app and the tempest-ptyd daemon.
//
// Transport: a user-only Unix domain socket. Every frame is
//
//   u32 BE length | u8 type | payload          (length counts type + payload)
//
// Control traffic is JSON (FRAME_JSON). Terminal bytes travel in binary
// frames so the hot path never pays for base64 or JSON string escaping.
//
// FROZEN CORE: these must never change, because any future Tempest must be
// able to enumerate and stop any past daemon:
//
//   - the frame layout above and FRAME_JSON;
//   - the request shapes of `hello`, `list`, `kill` and `shutdown`;
//   - in responses: `ok` and `error`; `protocol` and `terminals` of `hello`;
//     `terminals` of `list`; `remaining` of `shutdown`;
//   - of each terminal descriptor: `id`, `pid`, `startedAt`, and in `meta`
//     (app-owned, otherwise opaque) the optional `kind`, `label` and
//     `workspacePath`;
//   - on disk: `<dir>/ptyd-<build>.json` holding `pid`, `token` and
//     `socketPath` (see paths.ts).
//
// protocol.test.ts pins this list. Everything else is governed by
// PROTOCOL_VERSION.

export const PROTOCOL_VERSION = 1;

export const FRAME_JSON = 1;
/** daemon → app: u16 idLen | id | u32 seq | bytes */
export const FRAME_OUTPUT = 2;
/** app → daemon: u16 idLen | id | bytes */
export const FRAME_INPUT = 3;
/** daemon → app, sent just before the `attach` response: u32 reqId | u32 seq | bytes */
export const FRAME_REPLAY = 4;

export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

/** What the daemon does with its terminals when its last client goes away. */
export type DisconnectPolicy = "kill" | "keep";

export interface TerminalDescriptor {
  id: string;
  pid: number;
  cols: number;
  rows: number;
  /** Sequence number of the newest output chunk. */
  seq: number;
  startedAt: string;
  /** Opaque to the daemon; owned by the app. */
  meta?: unknown;
}

export type DaemonRequest =
  | {
      op: "hello";
      protocol: number;
      token: string;
      client?: { pid: number; version?: string };
      onDisconnect?: DisconnectPolicy;
    }
  | { op: "list" }
  | { op: "kill"; id: string }
  | { op: "shutdown"; killAll: boolean }
  | {
      op: "spawn";
      id: string;
      command: string[];
      cwd: string;
      env: Record<string, string>;
      cols: number;
      rows: number;
      meta?: unknown;
    }
  | { op: "attach"; id: string }
  | { op: "resize"; id: string; cols: number; rows: number }
  | { op: "setMeta"; id: string; meta: unknown }
  /**
   * Tell the daemon where the app's MCP server is, so its front door can
   * forward to it. Forgotten when this client disconnects.
   */
  | { op: "mcpUpstream"; port: number; token: string }
  /** Returns every retained hook event with a number greater than `after`. */
  | { op: "hooks"; after?: number }
  /**
   * Add an event of the app's own to the hook journal, in the same JSON form
   * a hook sends. For things only the app saw that change what the recorded
   * hooks mean, so a later launch replays them in order with the rest.
   */
  | { op: "hookNote"; payload: string }
  /**
   * The app has applied every replayed hook event numbered up to `upTo`, so
   * they are history for whichever app connects next. Sent once the events
   * have been acted on, not when they are received: an app that dies during
   * startup must not use up the news.
   */
  | { op: "hooksSeen"; upTo: number };

export type DaemonRequestEnvelope = DaemonRequest & {
  t: "req";
  /** Correlates the response. Omit for fire-and-forget requests. */
  rid?: number;
};

export interface DaemonResponse {
  t: "res";
  rid: number;
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

export type DaemonEvent =
  | { t: "ev"; ev: "exit"; id: string; code: number }
  /** A hook event an agent sent to the daemon's hook socket. `payload` is the hook's JSON text, unparsed. */
  | { t: "ev"; ev: "hook"; n: number; payload: string };

export interface JournaledHookEvent {
  n: number;
  payload: string;
  /**
   * False when no app was receiving hook events at the time, so nobody has
   * been shown this one. Absent means unknown; treat it as true.
   */
  attended?: boolean;
  /** Earlier events for the same process were dropped from the journal. */
  historyLost?: boolean;
}

export type DaemonMessage = DaemonRequestEnvelope | DaemonResponse | DaemonEvent;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function frame(type: number, payloadLength: number): { buf: Uint8Array; view: DataView } {
  const buf = new Uint8Array(5 + payloadLength);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 1 + payloadLength);
  buf[4] = type;
  return { buf, view };
}

export function encodeJsonFrame(message: DaemonMessage): Uint8Array {
  const body = encoder.encode(JSON.stringify(message));
  const { buf } = frame(FRAME_JSON, body.byteLength);
  buf.set(body, 5);
  return buf;
}

export function encodeOutputFrame(id: string, seq: number, data: Uint8Array): Uint8Array {
  const idBytes = encoder.encode(id);
  const { buf, view } = frame(FRAME_OUTPUT, 2 + idBytes.byteLength + 4 + data.byteLength);
  view.setUint16(5, idBytes.byteLength);
  buf.set(idBytes, 7);
  view.setUint32(7 + idBytes.byteLength, seq >>> 0);
  buf.set(data, 11 + idBytes.byteLength);
  return buf;
}

export function encodeInputFrame(id: string, data: Uint8Array): Uint8Array {
  const idBytes = encoder.encode(id);
  const { buf, view } = frame(FRAME_INPUT, 2 + idBytes.byteLength + data.byteLength);
  view.setUint16(5, idBytes.byteLength);
  buf.set(idBytes, 7);
  buf.set(data, 7 + idBytes.byteLength);
  return buf;
}

export function encodeReplayFrame(rid: number, seq: number, data: Uint8Array): Uint8Array {
  const { buf, view } = frame(FRAME_REPLAY, 8 + data.byteLength);
  view.setUint32(5, rid >>> 0);
  view.setUint32(9, seq >>> 0);
  buf.set(data, 13);
  return buf;
}

export type DecodedFrame =
  | { type: typeof FRAME_JSON; message: DaemonMessage }
  | { type: typeof FRAME_OUTPUT; id: string; seq: number; data: Uint8Array }
  | { type: typeof FRAME_INPUT; id: string; data: Uint8Array }
  | { type: typeof FRAME_REPLAY; rid: number; seq: number; data: Uint8Array };

/**
 * Incremental frame parser. Payload byte arrays handed out are copies, so
 * callers may retain them (ring buffers do).
 */
export class FrameDecoder {
  private pending: Uint8Array = new Uint8Array(0);

  /** Feed received bytes; returns every frame completed by them. Throws on a malformed stream. */
  push(chunk: Uint8Array): DecodedFrame[] {
    let buf: Uint8Array;
    if (this.pending.byteLength === 0) {
      buf = chunk;
    } else {
      buf = new Uint8Array(this.pending.byteLength + chunk.byteLength);
      buf.set(this.pending, 0);
      buf.set(chunk, this.pending.byteLength);
    }

    const frames: DecodedFrame[] = [];
    let offset = 0;
    while (buf.byteLength - offset >= 4) {
      const view = new DataView(buf.buffer, buf.byteOffset + offset);
      const length = view.getUint32(0);
      if (length < 1 || length > MAX_FRAME_BYTES) {
        throw new Error(`Invalid frame length ${length}`);
      }
      if (buf.byteLength - offset - 4 < length) break;
      const body = buf.subarray(offset + 4, offset + 4 + length);
      const decoded = decodeFrameBody(body);
      if (decoded) frames.push(decoded);
      offset += 4 + length;
    }

    this.pending = offset === buf.byteLength ? new Uint8Array(0) : buf.slice(offset);
    return frames;
  }
}

function decodeFrameBody(body: Uint8Array): DecodedFrame | null {
  const type = body[0];
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  switch (type) {
    case FRAME_JSON:
      return { type, message: JSON.parse(decoder.decode(body.subarray(1))) as DaemonMessage };
    case FRAME_OUTPUT: {
      const idLen = view.getUint16(1);
      const id = decoder.decode(body.subarray(3, 3 + idLen));
      const seq = view.getUint32(3 + idLen);
      return { type, id, seq, data: body.slice(7 + idLen) };
    }
    case FRAME_INPUT: {
      const idLen = view.getUint16(1);
      const id = decoder.decode(body.subarray(3, 3 + idLen));
      return { type, id, data: body.slice(3 + idLen) };
    }
    case FRAME_REPLAY:
      return { type, rid: view.getUint32(1), seq: view.getUint32(5), data: body.slice(9) };
    default:
      // Unknown frame types are skipped so newer peers can add them.
      return null;
  }
}

/**
 * Write side of a Bun socket. `socket.write` may accept only part of a
 * buffer; the remainder is queued and sent on `drain`.
 */
export class FrameWriter {
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;

  constructor(private readonly socket: { write(data: Uint8Array): number }) {}

  /** Bytes accepted by `send` but not yet handed to the kernel. */
  get backlog(): number {
    return this.queuedBytes;
  }

  send(buf: Uint8Array): void {
    if (this.queue.length > 0) {
      this.queue.push(buf);
      this.queuedBytes += buf.byteLength;
      return;
    }
    const written = this.socket.write(buf);
    if (written < 0) {
      // Socket is closed or errored; the close handler will clean up.
      return;
    }
    if (written < buf.byteLength) {
      const rest = buf.subarray(written);
      this.queue.push(rest);
      this.queuedBytes += rest.byteLength;
    }
  }

  /** Call from the socket's `drain` handler. */
  drain(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      const written = this.socket.write(head);
      if (written < 0) {
        this.queue = [];
        this.queuedBytes = 0;
        return;
      }
      this.queuedBytes -= written;
      if (written < head.byteLength) {
        this.queue[0] = head.subarray(written);
        return;
      }
      this.queue.shift();
    }
  }
}
