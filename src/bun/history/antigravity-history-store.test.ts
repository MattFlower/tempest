import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AntigravityHistoryMetadataCache, workspaceFromMetadataBlob } from "./antigravity-metadata-cache";
import { AntigravityHistoryStore } from "./antigravity-history-store";
import { conversationIdFromTranscriptPath, transcriptPathsFor } from "./antigravity-paths";

const root = join("/tmp", `tempest-agy-history-test-${process.pid}-${Date.now()}`);
const brainDir = join(root, "brain");
const conversationsDir = join(root, "conversations");
const cacheFilePath = join(root, "cache.json");

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(conversationsDir, { recursive: true });
});

function writeTranscript(id: string, prompt: string, extra: object[] = []): string {
  const { full, truncated } = transcriptPathsFor(id, brainDir);
  mkdirSync(join(full, ".."), { recursive: true });
  const lines = [
    { type: "USER_INPUT", created_at: "2026-01-02T03:04:05Z", content: `<USER_REQUEST>${prompt}</USER_REQUEST>` },
    ...extra,
  ].map((l) => JSON.stringify(l));
  writeFileSync(full, lines.join("\n") + "\n");
  writeFileSync(truncated, lines.join("\n") + "\n");
  return full;
}

/** Minimal protobuf: field 1 = length-delimited string, as agy stores workspace URIs. */
function protoString(value: string, tag = 0x0a): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  const length = bytes.length < 0x80 ? [bytes.length] : [(bytes.length & 0x7f) | 0x80, bytes.length >> 7];
  return new Uint8Array([tag, ...length, ...bytes]);
}

function writeMetadataDb(id: string, blob: Uint8Array): void {
  const db = new Database(join(conversationsDir, `${id}.db`));
  db.run("CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))");
  db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(blob);
  db.close();
}

function newCache(): AntigravityHistoryMetadataCache {
  return new AntigravityHistoryMetadataCache({ brainDir, conversationsDir, cacheFilePath });
}

describe("workspaceFromMetadataBlob", () => {
  it("reads the first length-prefixed file URI, decoding escapes", () => {
    const blob = new Uint8Array([
      ...protoString("not a uri", 0x12),
      ...protoString("file:///Users/me/my%20app"),
      ...protoString("file:///Users/me/other"),
    ]);
    expect(workspaceFromMetadataBlob(blob)).toBe("/Users/me/my app");
  });

  it("handles two-byte lengths", () => {
    const long = "/Users/me/" + "x".repeat(200);
    expect(workspaceFromMetadataBlob(protoString(`file://${long}`))).toBe(long);
  });

  it("skips Tempest's own injected workspace directory", () => {
    const blob = new Uint8Array([
      ...protoString("file:///var/folders/T/tempest-agy/abc"),
      ...protoString("file:///Users/me/app"),
    ]);
    expect(workspaceFromMetadataBlob(blob)).toBe("/Users/me/app");
  });
});

describe("AntigravityHistoryMetadataCache", () => {
  it("indexes transcripts with prompt, timestamps and the db workspace", () => {
    const fileA = writeTranscript(ID_A, "first task");
    writeMetadataDb(ID_A, protoString("file:///Users/me/app"));
    writeTranscript(ID_B, "second task");

    const cache = newCache();
    cache.scan();

    expect(cache.sessions("all").map((s) => s.conversationId).sort()).toEqual([ID_A, ID_B]);
    expect(cache.sessions("project", "/Users/me/app")).toEqual([
      expect.objectContaining({ filePath: fileA, firstPrompt: "first task", createdAt: "2026-01-02T03:04:05Z" }),
    ]);
  });

  it("prefers the workspace reported by hooks and keeps it across reloads", async () => {
    writeTranscript(ID_A, "task");
    writeMetadataDb(ID_A, protoString("file:///Users/me/elsewhere"));

    const cache = newCache();
    cache.scan();
    expect(cache.recordWorkspace(ID_A.toUpperCase(), "/Users/me/app")).toBe(true);
    expect(cache.recordWorkspace(ID_A, "/Users/me/app")).toBe(false);
    await cache.save();

    const reloaded = newCache();
    await reloaded.load();
    reloaded.scan();
    expect(reloaded.sessions("project", "/Users/me/app").map((s) => s.conversationId)).toEqual([ID_A]);
  });

  it("ignores non-conversation directories", () => {
    mkdirSync(join(brainDir, "scratch"), { recursive: true });
    const cache = newCache();
    cache.scan();
    expect(cache.sessions("all")).toEqual([]);
  });
});

describe("AntigravityHistoryStore", () => {
  const noSearch = { isAvailable: false, search: async () => [] };

  it("owns and resolves transcripts under the brain dir only", async () => {
    const file = writeTranscript(ID_A, "task");
    const store = new AntigravityHistoryStore(newCache(), noSearch);
    await store.initialize();

    expect(store.ownsSessionFile(file)).toBe(true);
    expect(store.ownsSessionFile("/elsewhere/transcript_full.jsonl")).toBe(false);
    expect(store.resolveConversationId(file)).toBe(ID_A);
    expect(conversationIdFromTranscriptPath(join(brainDir, "scratch", "x.jsonl"), brainDir)).toBeUndefined();
  });

  it("finds sessions that edited a file, for AI Context", async () => {
    writeTranscript(ID_A, "edit it", [
      {
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "write_file", args: { Path: "/Users/me/app/src/a.ts", Content: "x" } }],
      },
    ]);
    writeTranscript(ID_B, "read it", [
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/Users/me/app/src/a.ts" } }] },
    ]);
    const store = new AntigravityHistoryStore(newCache(), noSearch);

    const matches = await store.sessionsWithToolCallsForFile("/Users/me/app/src/a.ts", "all");
    expect(matches.map((m) => m.firstPrompt)).toEqual(["edit it"]);

    const messages = await store.getMessages(matches[0]!.filePath);
    expect(messages.map((m) => m.type)).toEqual(["user", "assistant"]);
    expect(messages[1]?.toolCalls?.[0]).toMatchObject({ tool: "Write", summary: "/Users/me/app/src/a.ts" });
  });

  it("maps search hits back to cached sessions within scope", async () => {
    const fileA = writeTranscript(ID_A, "alpha");
    writeTranscript(ID_B, "beta");
    const cache = newCache();
    const searcher = {
      isAvailable: true,
      search: async () => [fileA, transcriptPathsFor(ID_A, brainDir).truncated, transcriptPathsFor(ID_B, brainDir).full],
    };
    const store = new AntigravityHistoryStore(cache, searcher);
    await store.initialize();
    cache.recordWorkspace(ID_A, "/Users/me/app");

    expect((await store.searchSessions("x", "all")).map((s) => s.firstPrompt).sort()).toEqual(["alpha", "beta"]);
    expect((await store.searchSessions("x", "project", "/Users/me/app")).map((s) => s.firstPrompt)).toEqual([
      "alpha",
    ]);
  });
});
