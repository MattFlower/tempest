// ============================================================
// Session change markers for MonacoEditorPane: gutter bars for the lines
// a coding-agent session added or modified, a marker where it deleted
// lines, and a hover on each showing what the lines used to be.
// Recomputed (debounced) as the buffer changes.
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import type * as MonacoNs from "monaco-editor";
import type { editor } from "monaco-editor";
import type { SessionFileBaseline, SessionInsightsAgentKind } from "../../../../shared/ipc-types";
import { api } from "../../state/rpc-client";
import { computeLineChanges, type LineChange } from "./line-changes";

/** Which session's changes an editor tab should mark. */
export interface SessionChangesRef {
  agentKind: SessionInsightsAgentKind;
  sessionId?: string;
  workspacePath: string;
}

const RECOMPUTE_MS = 250;
const HOVER_MAX_LINES = 40;
const STYLE_ID = "tempest-session-change-styles";

const CSS = `
.tempest-chg-glyph { margin-left: 5px; width: 3px !important; border-radius: 1px; }
.tempest-chg-glyph-added { background: var(--ctp-green); }
.tempest-chg-glyph-modified { background: var(--ctp-blue); }
.tempest-chg-glyph-deleted { background: transparent; overflow: visible !important; }
.tempest-chg-glyph-deleted::after {
  content: ""; position: absolute; top: -5px; left: 0;
  border-left: 7px solid var(--ctp-red);
  border-top: 5px solid transparent; border-bottom: 5px solid transparent;
}
.tempest-chg-line-added { background: color-mix(in srgb, var(--ctp-green) 9%, transparent); }
.tempest-chg-line-modified { background: color-mix(in srgb, var(--ctp-blue) 9%, transparent); }
`;

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

export function baselineLabel(source: SessionFileBaseline["source"]): string {
  return source === "commit" ? "In the last commit" : "Before this session";
}

function hoverMarkdown(change: LineChange, language: string, source: SessionFileBaseline["source"]): string {
  if (change.kind === "added") return `**Added** · not in the version ${source === "commit" ? "last committed" : "from before this session"}`;
  const shown = change.oldLines.slice(0, HOVER_MAX_LINES);
  const body = shown.join("\n");
  // A fence longer than any backtick run inside the code.
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  const more = change.oldLines.length > shown.length ? `\n\n… ${change.oldLines.length - shown.length} more lines` : "";
  const verb = change.kind === "deleted" ? "Deleted" : "Changed";
  return `**${verb}** · ${baselineLabel(source).toLowerCase()}:\n\n${fence}${language}\n${body}\n${fence}${more}`;
}

const RULER_COLORS: Record<LineChange["kind"], string> = {
  added: "#a6e3a1",
  modified: "#89b4fa",
  deleted: "#f38ba8",
};

function toDecoration(
  monaco: typeof MonacoNs,
  change: LineChange,
  language: string,
  source: SessionFileBaseline["source"],
): editor.IModelDeltaDecoration {
  return {
    range: new monaco.Range(change.startLine, 1, change.endLine, 1),
    options: {
      isWholeLine: true,
      className: change.kind === "deleted" ? undefined : `tempest-chg-line-${change.kind}`,
      glyphMarginClassName: `tempest-chg-glyph tempest-chg-glyph-${change.kind}`,
      glyphMarginHoverMessage: { value: hoverMarkdown(change, language, source) },
      overviewRuler: { color: RULER_COLORS[change.kind], position: monaco.editor.OverviewRulerLane.Left },
    },
  };
}

export function useSessionChangeMarkers(opts: {
  sessionChanges?: SessionChangesRef;
  filePath: string;
  language: string;
  editorReady: boolean;
  editorRef: React.RefObject<editor.IStandaloneCodeEditor | null>;
  monacoRef: React.RefObject<typeof MonacoNs | null>;
  /** Scroll to the first change once markers appear (skip when opening at a specific line). */
  revealFirst: boolean;
}) {
  const { sessionChanges, filePath, language, editorReady, editorRef, monacoRef, revealFirst } = opts;
  const [baseline, setBaseline] = useState<SessionFileBaseline | null>(null);
  const [changes, setChanges] = useState<LineChange[]>([]);
  const revealedRef = useRef(false);
  const changesRef = useRef<LineChange[]>([]);

  const agentKind = sessionChanges?.agentKind;
  const sessionId = sessionChanges?.sessionId;
  const workspacePath = sessionChanges?.workspacePath;

  useEffect(() => {
    if (!agentKind || !workspacePath) return;
    let cancelled = false;
    api
      .getSessionFileBaseline({ agentKind, sessionId, workspacePath, filePath })
      .then((b: SessionFileBaseline) => {
        if (!cancelled) setBaseline(b);
      })
      .catch((err: unknown) => console.warn("[session-changes] baseline failed:", err));
    return () => {
      cancelled = true;
    };
  }, [agentKind, sessionId, workspacePath, filePath]);

  useEffect(() => {
    const ed = editorRef.current;
    const monaco = monacoRef.current;
    const base = baseline?.content;
    if (!editorReady || !ed || !monaco || base == null || !baseline) return;
    ensureStyles();
    ed.updateOptions({ glyphMargin: true });
    const collection = ed.createDecorationsCollection();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const update = () => {
      const current = ed.getModel()?.getValue() ?? "";
      const next = computeLineChanges(base, current);
      changesRef.current = next;
      setChanges(next);
      collection.set(next.map((c) => toDecoration(monaco, c, language, baseline.source)));
      if (revealFirst && !revealedRef.current && next.length > 0) {
        revealedRef.current = true;
        ed.revealLineInCenter(next[0]!.startLine);
      }
    };
    update();
    const sub = ed.onDidChangeModelContent(() => {
      clearTimeout(timer);
      timer = setTimeout(update, RECOMPUTE_MS);
    });
    return () => {
      sub.dispose();
      clearTimeout(timer);
      collection.clear();
    };
  }, [editorReady, baseline, language, editorRef, monacoRef, revealFirst]);

  /** Move the cursor to the next (+1) or previous (-1) change, wrapping around. */
  const goToChange = useCallback(
    (direction: 1 | -1) => {
      const ed = editorRef.current;
      const list = changesRef.current;
      if (!ed || list.length === 0) return;
      const line = ed.getPosition()?.lineNumber ?? 0;
      const target =
        direction === 1
          ? (list.find((c) => c.startLine > line) ?? list[0]!)
          : ([...list].reverse().find((c) => c.endLine < line) ?? list[list.length - 1]!);
      ed.setPosition({ lineNumber: target.startLine, column: 1 });
      ed.revealLineInCenter(target.startLine);
      ed.focus();
    },
    [editorRef],
  );

  return { baseline, changes, goToChange };
}
