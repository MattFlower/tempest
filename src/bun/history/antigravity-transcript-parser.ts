// ============================================================
// Antigravity transcript parser
//
// Parses agy's `transcript_full.jsonl` (one step per line) into the
// shared ParsedMessage shape. Step shapes seen in practice:
//
//   {type:"USER_INPUT", source:"USER_EXPLICIT", created_at, content}
//     content wraps the prompt in <USER_REQUEST>…</USER_REQUEST>, followed
//     by agy-added <ADDITIONAL_METADATA> / <USER_SETTINGS_CHANGE> blocks.
//   {type:"PLANNER_RESPONSE", source:"MODEL", created_at, model,
//    content?, thinking?, tool_calls?: [{name, args}]}
//     args is an object in transcript_full.jsonl. transcript.jsonl stores
//     it as a JSON string whose values are themselves JSON-encoded.
//   {type:"GENERIC", content}         — tool output (skipped)
//   {type:"SYSTEM_MESSAGE", content}  — injected context (skipped)
//   {type:"ERROR_MESSAGE", error}     — shown as a system message
//
// Tool names are normalized to Claude's (Bash / Read / Write / Edit) and
// edit arguments to Claude's {file_path, old_string, new_string} /
// {file_path, content} shapes so AIContextProvider and ToolCallBadge can
// render them unchanged.
// ============================================================

import type { ParsedMessage, ToolCallInfo } from "./jsonl-parser";
import { buildApplyPatchToolCalls } from "./codex-jsonl-parser";

export type AntigravityParseResult =
  | { kind: "message"; message: ParsedMessage }
  | { kind: "skipped" };

export function parseLine(line: string): AntigravityParseResult {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "skipped" };

  let obj: Record<string, any>;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return { kind: "skipped" };
  }
  if (typeof obj !== "object" || obj === null) return { kind: "skipped" };

  const timestamp = typeof obj.created_at === "string" ? obj.created_at : undefined;

  switch (obj.type) {
    case "USER_INPUT": {
      if (typeof obj.content !== "string") return { kind: "skipped" };
      const textContent = extractUserRequest(obj.content);
      if (!textContent) return { kind: "skipped" };
      return message("user", timestamp, textContent, []);
    }
    case "PLANNER_RESPONSE": {
      const textContent =
        typeof obj.content === "string" && obj.content.trim() ? obj.content : undefined;
      const toolCalls = Array.isArray(obj.tool_calls)
        ? obj.tool_calls.flatMap((call: unknown) => buildToolCalls(call))
        : [];
      if (!textContent && toolCalls.length === 0) return { kind: "skipped" };
      return message("assistant", timestamp, textContent, toolCalls);
    }
    case "ERROR_MESSAGE": {
      const text = typeof obj.error === "string" ? obj.error : undefined;
      if (!text) return { kind: "skipped" };
      return message("system", timestamp, text, []);
    }
    default:
      return { kind: "skipped" };
  }
}

/** Parse an entire transcript file into ordered ParsedMessages. */
export async function parseFile(filePath: string): Promise<ParsedMessage[]> {
  const text = await Bun.file(filePath).text();
  return parseText(text);
}

export function parseText(text: string): ParsedMessage[] {
  const parsed: ParsedMessage[] = [];
  for (const line of text.split("\n")) {
    const result = parseLine(line);
    if (result.kind === "message") parsed.push(result.message);
  }
  return parsed;
}

/**
 * The text the user typed: the body of the <USER_REQUEST> block when
 * present, otherwise the whole content.
 */
export function extractUserRequest(content: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  return (match ? match[1]! : content).trim();
}

/** Normalize an agy tool name to Claude's Title Case. */
export function normalizeToolName(name: string): string {
  switch (name) {
    case "run_command":
      return "Bash";
    case "read_file":
    case "view_file":
      return "Read";
    case "write_file":
    case "write_to_file":
    case "create_file":
      return "Write";
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "apply_patch":
      return "Edit";
    case "grep_search":
      return "Grep";
    case "find_by_name":
      return "Glob";
    case "list_dir":
      return "LS";
    default:
      if (name.length === 0) return name;
      return name[0]!.toUpperCase() + name.slice(1);
  }
}

// --- Private helpers ---

function message(
  type: "user" | "assistant" | "system",
  timestamp: string | undefined,
  textContent: string | undefined,
  toolCalls: ToolCallInfo[],
): AntigravityParseResult {
  return {
    kind: "message",
    message: {
      type,
      timestamp,
      textContent,
      toolCalls,
      searchableText: buildSearchableText(textContent, toolCalls),
    },
  };
}

/**
 * Arguments as a plain object. Handles both the object form and the
 * transcript.jsonl form, where args is a JSON string and each value is
 * itself JSON-encoded (`{"Path":"\"/a/b\""}`).
 */
export function parseToolArgs(raw: unknown): Record<string, any> {
  let args: unknown = raw;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return { input: raw };
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};

  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    out[key] = typeof raw === "string" ? decodeEncodedValue(value) : value;
  }
  return out;
}

function decodeEncodedValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function firstString(args: Record<string, any>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

const PATH_KEYS = ["Path", "TargetFile", "AbsolutePath", "FilePath", "File", "path", "file_path"];
const CONTENT_KEYS = ["Content", "CodeContent", "content"];
const OLD_KEYS = ["TargetContent", "OldString", "OldContent", "old_string"];
const NEW_KEYS = ["ReplacementContent", "NewString", "NewContent", "new_string"];

function buildToolCalls(call: unknown): ToolCallInfo[] {
  if (!call || typeof call !== "object") return [];
  const rawName = typeof (call as any).name === "string" ? (call as any).name : "";
  if (!rawName) return [];
  const args = parseToolArgs((call as any).args);
  const name = normalizeToolName(rawName);
  const filePath = firstString(args, PATH_KEYS);

  if (name === "Write" && filePath) {
    return [
      shapedCall("Write", filePath, {
        file_path: filePath,
        content: firstString(args, CONTENT_KEYS) ?? "",
      }),
    ];
  }

  if (name === "Edit") {
    const patch = rawName === "apply_patch" ? firstString(args, ["input", "Patch", "patch"]) : undefined;
    if (patch) {
      const calls = buildApplyPatchToolCalls(patch);
      if (calls) return calls;
    }
    if (filePath) {
      const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [args];
      const edits = chunks.flatMap((chunk: unknown) => {
        if (!chunk || typeof chunk !== "object") return [];
        const oldString = firstString(chunk as Record<string, any>, OLD_KEYS);
        const newString = firstString(chunk as Record<string, any>, NEW_KEYS);
        if (oldString === undefined && newString === undefined) return [];
        return [
          shapedCall("Edit", filePath, {
            file_path: filePath,
            old_string: oldString ?? "",
            new_string: newString ?? "",
          }),
        ];
      });
      if (edits.length > 0) return edits;
    }
  }

  return [genericCall(rawName, name, args, filePath)];
}

function shapedCall(name: string, filePath: string, json: Record<string, string>): ToolCallInfo {
  return {
    name,
    inputSummary: filePath,
    fullInput: stringify(json),
    inputParamCount: Object.keys(json).length,
  };
}

function genericCall(
  rawName: string,
  name: string,
  args: Record<string, any>,
  filePath: string | undefined,
): ToolCallInfo {
  // Keep a `file_path` key so AIContextProvider can match by path even
  // when the edit shape wasn't recognized.
  const input = filePath && args.file_path === undefined ? { file_path: filePath, ...args } : args;
  return {
    name,
    inputSummary: summarize(rawName, args, filePath),
    fullInput: stringify(input),
    inputParamCount: Object.keys(args).length,
  };
}

function summarize(rawName: string, args: Record<string, any>, filePath: string | undefined): string {
  if (rawName === "run_command") {
    const command = firstString(args, ["CommandLine", "Command", "command"]);
    if (command) return command;
  }
  if (filePath) return filePath;
  const query = firstString(args, ["Query", "Pattern", "SearchPath", "DirectoryPath", "Url", "query"]);
  if (query) return query;
  const keys = Object.keys(args).sort().join(" ");
  return keys ? `${rawName} ${keys}` : rawName;
}

function stringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, sortKeysReplacer, 2);
  } catch {
    return undefined;
  }
}

function sortKeysReplacer(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[k] = (value as Record<string, unknown>)[k];
    }
    return sorted;
  }
  return value;
}

function buildSearchableText(
  textContent: string | undefined,
  toolCalls: ToolCallInfo[],
): string | undefined {
  const parts: string[] = [];
  if (textContent) parts.push(textContent);
  for (const call of toolCalls) {
    parts.push(call.name);
    if (call.inputSummary) parts.push(call.inputSummary);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}
