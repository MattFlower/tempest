// ============================================================
// Claude Code transcript → InsightsAccumulator.
// Transcripts live at ~/.claude/projects/<encoded cwd>/<session>.jsonl.
// ============================================================

import { basename, join } from "node:path";
import { flattenText, type InsightsAccumulator } from "./insights-accumulator";

/** Rough per-image context cost, in characters (≈1.5k tokens at 4 chars/token). */
const IMAGE_CHARS = 6000;
const ADD_DIR = /<command-name>\/add-dir<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/;

export function ingestClaudeRecord(acc: InsightsAccumulator, rec: any): void {
  if (!rec || typeof rec !== "object" || rec.isSidechain) return;
  if (typeof rec.cwd === "string" && rec.cwd) acc.cwd = rec.cwd;
  if (typeof rec.gitBranch === "string" && rec.gitBranch && rec.gitBranch !== "HEAD") acc.gitBranch = rec.gitBranch;
  const ts: string | undefined = typeof rec.timestamp === "string" ? rec.timestamp : undefined;

  switch (rec.type) {
    case "custom-title":
      if (typeof rec.customTitle === "string") acc.title = rec.customTitle;
      return;
    case "summary":
      if (!acc.title && typeof rec.summary === "string") acc.title = rec.summary;
      return;
    case "attachment":
      ingestAttachment(acc, rec);
      return;
    case "file-history-snapshot":
      ingestFileHistory(acc, rec);
      return;
    case "system":
      if (rec.subtype === "compact_boundary") acc.compacted();
      return;
    case "user":
      ingestUser(acc, rec, ts);
      return;
    case "assistant":
      ingestAssistant(acc, rec, ts);
      return;
  }
}

function ingestAttachment(acc: InsightsAccumulator, rec: any): void {
  const att = rec.attachment;
  if (att?.type === "environment" && att.snapshot) {
    const snap = att.snapshot;
    if (typeof snap.workingDirectory === "string") acc.cwd = snap.workingDirectory;
    if (typeof snap.isWorktree === "boolean") acc.isWorktree = snap.isWorktree;
    if (Array.isArray(snap.additionalWorkingDirectories)) {
      for (const d of snap.additionalWorkingDirectories) {
        if (typeof d === "string") acc.addDirectory(d);
        else if (d && typeof d.path === "string") acc.addDirectory(d.path);
      }
    }
  }
  if (att?.type === "model" && typeof att.identity?.modelId === "string") {
    acc.model = att.identity.modelId;
  }
  acc.addChars("attachments", flattenText(rec.rendered).length);
}

/**
 * Claude Code backs up each file before editing it, under
 * ~/.claude/file-history/<session>/<backupFileName>. Version 1 is the file
 * as it was before the session touched it (`backupFileName: null` = it
 * didn't exist yet).
 */
function ingestFileHistory(acc: InsightsAccumulator, rec: any): void {
  const backups = rec.snapshot?.trackedFileBackups;
  if (!backups || typeof backups !== "object") return;
  for (const [key, value] of Object.entries<any>(backups)) {
    if (!value || typeof value.version !== "number") continue;
    const path = typeof value.realParentDir === "string" ? join(value.realParentDir, basename(key)) : key;
    acc.recordFileBackup(path, value.version, typeof value.backupFileName === "string" ? value.backupFileName : null);
  }
}

function ingestUser(acc: InsightsAccumulator, rec: any, ts?: string): void {
  const content = rec.message?.content;
  if (typeof content === "string") {
    const addDir = ADD_DIR.exec(content);
    if (addDir) acc.addDirectory(addDir[1]!);
    acc.addChars("user", content.length);
    if (!rec.isMeta && !rec.isCompactSummary && !content.startsWith("<")) acc.turns += 1;
    return;
  }
  if (!Array.isArray(content)) return;
  let countedTurn = false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "tool_result") {
      const text = flattenText(block.content);
      acc.addChars("toolResults", text.length);
      if (Array.isArray(block.content)) {
        for (const inner of block.content) if (inner?.type === "image") acc.addChars("toolResults", IMAGE_CHARS);
      }
      acc.toolResult(block.tool_use_id, text, ts);
    } else if (block.type === "text" && typeof block.text === "string") {
      acc.addChars("user", block.text.length);
      if (!countedTurn && !rec.isMeta && !block.text.startsWith("<")) {
        acc.turns += 1;
        countedTurn = true;
      }
    } else if (block.type === "image") {
      acc.addChars("user", IMAGE_CHARS);
    }
  }
}

function ingestAssistant(acc: InsightsAccumulator, rec: any, ts?: string): void {
  const msg = rec.message;
  if (!msg) return;
  if (typeof msg.model === "string" && msg.model && msg.model !== "<synthetic>") acc.model = msg.model;
  const usage = msg.usage;
  if (usage && typeof usage === "object") {
    const used =
      num(usage.input_tokens) +
      num(usage.cache_creation_input_tokens) +
      num(usage.cache_read_input_tokens) +
      num(usage.output_tokens);
    if (used > 0) acc.usedTokens = used;
  }
  if (!Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      acc.addChars("assistant", block.text.length);
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      acc.addChars("assistant", block.thinking.length);
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      acc.addChars("toolCalls", block.name.length + JSON.stringify(block.input ?? {}).length);
      acc.toolCall(block.id, block.name, block.input, ts);
    }
  }
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Context window for a Claude model id; long-context sessions show up as usage above 200k. */
export function claudeContextWindow(model: string | undefined, usedTokens: number | undefined): number {
  if ((model && /\[1m\]/i.test(model)) || (usedTokens ?? 0) > 200_000) return 1_000_000;
  return 200_000;
}
