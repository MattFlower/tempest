// ============================================================
// Codex rollout → InsightsAccumulator.
// Rollouts live at ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl[.zst].
// ============================================================

import { asObject, flattenText, type InsightsAccumulator } from "./insights-accumulator";

export function ingestCodexRecord(acc: InsightsAccumulator, rec: any): void {
  if (!rec || typeof rec !== "object") return;
  const p = rec.payload;
  const ts: string | undefined = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
  if (!p || typeof p !== "object") return;

  switch (rec.type) {
    case "session_meta": {
      if (typeof p.cwd === "string") acc.cwd = p.cwd;
      if (typeof p.git?.branch === "string" && p.git.branch) acc.gitBranch = p.git.branch;
      if (Array.isArray(p.runtime_workspace_roots)) {
        for (const r of p.runtime_workspace_roots) if (typeof r === "string") acc.addDirectory(r);
      }
      const instructions = typeof p.base_instructions?.text === "string" ? p.base_instructions.text : p.instructions;
      if (typeof instructions === "string") acc.addChars("system", instructions.length);
      return;
    }
    case "turn_context":
      if (typeof p.cwd === "string") acc.cwd = p.cwd;
      if (typeof p.model === "string" && p.model) acc.model = p.model;
      return;
    case "compacted":
      acc.compacted();
      return;
    case "event_msg":
      if (p.type === "token_count" && p.info) {
        const last = p.info.last_token_usage;
        if (last) {
          const used = num(last.input_tokens) + num(last.output_tokens);
          if (used > 0) acc.usedTokens = used;
        }
        if (num(p.info.model_context_window) > 0) acc.windowTokens = p.info.model_context_window;
      } else if (p.type === "user_message") {
        acc.turns += 1;
      } else if (p.type === "context_compacted") {
        acc.compacted();
      }
      return;
    case "response_item":
      ingestResponseItem(acc, p, ts);
      return;
  }
}

function ingestResponseItem(acc: InsightsAccumulator, p: any, ts?: string): void {
  switch (p.type) {
    case "message": {
      const text = flattenText(p.content);
      if (p.role === "developer" || p.role === "system") acc.addChars("system", text.length);
      else if (p.role === "assistant") acc.addChars("assistant", text.length);
      else if (text.trimStart().startsWith("<") || text.startsWith("# AGENTS.md")) acc.addChars("attachments", text.length);
      else acc.addChars("user", text.length);
      return;
    }
    case "reasoning":
      acc.addChars("assistant", flattenText(p.summary).length);
      return;
    case "function_call": {
      const args = typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? {});
      acc.addChars("toolCalls", String(p.name ?? "").length + args.length);
      acc.toolCall(p.call_id, String(p.name ?? ""), asObject(args) ?? args, ts);
      return;
    }
    case "custom_tool_call": {
      const input = typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? "");
      acc.addChars("toolCalls", String(p.name ?? "").length + input.length);
      acc.toolCall(p.call_id, String(p.name ?? ""), input, ts);
      return;
    }
    case "local_shell_call": {
      const command = p.action?.command;
      acc.toolCall(p.call_id, "shell", { command }, ts);
      return;
    }
    case "function_call_output":
    case "custom_tool_call_output":
    case "local_shell_call_output": {
      const text = flattenText(p.output);
      acc.addChars("toolResults", text.length);
      acc.toolResult(p.call_id, text, ts);
      return;
    }
    case "web_search_call": {
      const action = p.action ?? {};
      const queries: unknown[] = Array.isArray(action.queries) ? action.queries : [action.query];
      for (const q of queries) if (typeof q === "string" && q) acc.toolCall(undefined, "web_search", { query: q }, ts);
      if (typeof action.url === "string") acc.toolCall(undefined, "web_fetch", { url: action.url }, ts);
      return;
    }
  }
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
