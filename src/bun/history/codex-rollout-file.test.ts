import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isCompressedRollout,
  isRolloutFile,
  readRolloutHeadSync,
  readRolloutText,
  rolloutStem,
} from "./codex-rollout-file";
import { parseFile } from "./codex-jsonl-parser";
import { extractSessionIdFromFilename } from "./codex-metadata-cache";

const ID = "01a1c29b-39e3-7a03-aee0-b677795f610f";
const STEM = `rollout-2026-11-09T18-18-35-${ID}`;
const CONTENT =
  JSON.stringify({ type: "session_meta", payload: { id: ID, cwd: "/tmp/proj" } }) + "\n" +
  JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  }) + "\n";

const dir = mkdtempSync(join(tmpdir(), "codex-rollout-"));
const plain = join(dir, `${STEM}.jsonl`);
const zst = join(dir, `${STEM}.jsonl.zst`);
writeFileSync(plain, CONTENT);
writeFileSync(zst, Bun.zstdCompressSync(Buffer.from(CONTENT)));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("codex rollout files", () => {
  test("recognizes plain and zstd-compressed rollouts", () => {
    expect(isRolloutFile(plain)).toBe(true);
    expect(isRolloutFile(zst)).toBe(true);
    expect(isRolloutFile("notes.jsonl")).toBe(false);
    expect(isRolloutFile(`${STEM}.json`)).toBe(false);
    expect(isCompressedRollout(plain)).toBe(false);
    expect(isCompressedRollout(zst)).toBe(true);
  });

  test("stem and session id ignore the compression suffix", () => {
    expect(rolloutStem(zst)).toBe(STEM);
    expect(rolloutStem(plain)).toBe(STEM);
    expect(extractSessionIdFromFilename(zst)).toBe(ID);
    expect(extractSessionIdFromFilename(plain)).toBe(ID);
  });

  test("reads identical text from both encodings", async () => {
    expect(await readRolloutText(plain)).toBe(CONTENT);
    expect(await readRolloutText(zst)).toBe(CONTENT);
  });

  test("head read is capped and decompressed", () => {
    const decode = (b: Uint8Array) => new TextDecoder().decode(b);
    expect(decode(readRolloutHeadSync(plain, 20))).toBe(CONTENT.slice(0, 20));
    expect(decode(readRolloutHeadSync(zst, 20))).toBe(CONTENT.slice(0, 20));
    expect(decode(readRolloutHeadSync(zst, 1 << 20))).toBe(CONTENT);
  });

  test("parseFile parses a compressed rollout", async () => {
    const messages = await parseFile(zst);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.type).toBe("user");
    expect(messages[0]!.textContent).toBe("hello");
  });
});
