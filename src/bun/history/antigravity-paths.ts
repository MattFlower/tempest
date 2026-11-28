// ============================================================
// Antigravity CLI (`agy`) on-disk layout.
//
//   ~/.gemini/antigravity-cli/
//     brain/<conversation-id>/.system_generated/logs/
//       transcript_full.jsonl   — every step, untruncated (preferred)
//       transcript.jsonl        — same steps, long fields truncated
//     conversations/<conversation-id>.db  — SQLite; trajectory metadata
//     conversations/<conversation-id>.pb  — older, encrypted format
// ============================================================

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

export const ANTIGRAVITY_CLI_ROOT = join(homedir(), ".gemini", "antigravity-cli");
export const ANTIGRAVITY_BRAIN_DIR = join(ANTIGRAVITY_CLI_ROOT, "brain");
export const ANTIGRAVITY_CONVERSATIONS_DIR = join(ANTIGRAVITY_CLI_ROOT, "conversations");

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAntigravityConversationId(id: string): boolean {
  return CONVERSATION_ID.test(id);
}

/** Directory holding a conversation's transcripts, relative to the brain dir. */
export const TRANSCRIPT_LOG_SUBDIR = join(".system_generated", "logs");

export function transcriptPathsFor(
  conversationId: string,
  brainDir: string = ANTIGRAVITY_BRAIN_DIR,
): { full: string; truncated: string } {
  const logs = join(brainDir, conversationId, TRANSCRIPT_LOG_SUBDIR);
  return {
    full: join(logs, "transcript_full.jsonl"),
    truncated: join(logs, "transcript.jsonl"),
  };
}

/**
 * Conversation id for a transcript path under `brainDir`
 * (`<brainDir>/<id>/.system_generated/logs/transcript*.jsonl`).
 */
export function conversationIdFromTranscriptPath(
  filePath: string,
  brainDir: string = ANTIGRAVITY_BRAIN_DIR,
): string | undefined {
  const prefix = brainDir.endsWith(sep) ? brainDir : brainDir + sep;
  if (!filePath.startsWith(prefix)) return undefined;
  const id = filePath.slice(prefix.length).split(sep)[0] ?? "";
  return isAntigravityConversationId(id) ? id.toLowerCase() : undefined;
}

/** True when agy still has the conversation, so `--conversation <id>` can resume it. */
export async function antigravityConversationExists(conversationId: string): Promise<boolean> {
  if (!isAntigravityConversationId(conversationId)) return false;
  return (
    existsSync(join(ANTIGRAVITY_CONVERSATIONS_DIR, `${conversationId}.db`))
    || existsSync(join(ANTIGRAVITY_CONVERSATIONS_DIR, `${conversationId}.pb`))
    || existsSync(join(ANTIGRAVITY_BRAIN_DIR, conversationId))
  );
}
