// ============================================================
// PRMarkdown — renders a PR description (GitHub-flavoured
// markdown) inline. Raw HTML in the source is escaped, never
// rendered, so a PR body can't inject markup into the app.
// Images are shown as links, never fetched (see pr-markdown.ts).
// Link clicks open in the system browser.
// ============================================================

import { useMemo } from "react";
import { renderPRMarkdown } from "./pr-markdown";
import { api } from "../../state/rpc-client";

export function PRMarkdown({ source }: { source: string }) {
  const html = useMemo(() => renderPRMarkdown(source), [source]);

  if (!source.trim()) {
    return (
      <p className="text-sm italic" style={{ color: "var(--ctp-overlay1)" }}>
        No description provided.
      </p>
    );
  }

  return (
    <div
      className="cr-markdown"
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest("a");
        if (!a) return;
        e.preventDefault();
        const href = a.getAttribute("href");
        if (href && /^https?:\/\//i.test(href)) void api.openExternalUrl(href);
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
