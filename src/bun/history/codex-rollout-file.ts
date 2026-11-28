// ============================================================
// Codex rollout file helpers.
//
// Codex writes session rollouts under
// `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`. Newer Codex
// versions zstd-compress them in place as `rollout-<ts>-<uuid>.jsonl.zst`,
// so every reader has to accept both spellings.
// ============================================================

import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { basename } from "node:path";

const PLAIN_SUFFIX = ".jsonl";
const ZSTD_SUFFIX = ".jsonl.zst";

/** ripgrep glob matching both plain and compressed rollouts. */
export const ROLLOUT_GLOB = "rollout-*.jsonl*";

export function isCompressedRollout(filePath: string): boolean {
  return filePath.endsWith(ZSTD_SUFFIX);
}

/** True for `rollout-*.jsonl` and `rollout-*.jsonl.zst` (name or path). */
export function isRolloutFile(filePath: string): boolean {
  const name = basename(filePath);
  return (
    name.startsWith("rollout-") &&
    (name.endsWith(PLAIN_SUFFIX) || name.endsWith(ZSTD_SUFFIX))
  );
}

/** File name without the `.jsonl` / `.jsonl.zst` suffix. */
export function rolloutStem(filePath: string): string {
  const name = basename(filePath);
  if (name.endsWith(ZSTD_SUFFIX)) return name.slice(0, -ZSTD_SUFFIX.length);
  if (name.endsWith(PLAIN_SUFFIX)) return name.slice(0, -PLAIN_SUFFIX.length);
  return name;
}

/** Read a whole rollout as text, decompressing if needed. */
export async function readRolloutText(filePath: string): Promise<string> {
  const file = Bun.file(filePath);
  if (!isCompressedRollout(filePath)) return file.text();
  const decompressed = await Bun.zstdDecompress(await file.bytes());
  return new TextDecoder().decode(decompressed);
}

/**
 * Synchronously read up to `maxBytes` from the start of a rollout's
 * (decompressed) content. A compressed rollout is decompressed whole —
 * zstd frames can't be decoded from a short prefix — then truncated.
 */
export function readRolloutHeadSync(filePath: string, maxBytes: number): Uint8Array {
  if (isCompressedRollout(filePath)) {
    const decompressed = Bun.zstdDecompressSync(readFileSync(filePath));
    return decompressed.subarray(0, maxBytes);
  }
  const buffer = new Uint8Array(maxBytes);
  const fd = openSync(filePath, "r");
  try {
    let total = 0;
    while (total < maxBytes) {
      const n = readSync(fd, buffer, total, maxBytes - total, total);
      if (n <= 0) break;
      total += n;
    }
    return buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}
