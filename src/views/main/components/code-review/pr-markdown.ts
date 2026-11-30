// ============================================================
// PR description rendering (GitHub-flavoured markdown → HTML).
//
// Raw HTML in the source is escaped, never rendered, so a PR
// body can't inject markup into the app. Images are never
// fetched: a remote image in a PR body would tell its host who
// viewed the PR and when, so each one becomes a link instead.
// ============================================================

import markdownit from "markdown-it";

const md = markdownit({ html: false, linkify: true, typographer: false, breaks: false });

// GitHub task lists: "- [ ] foo" / "- [x] foo" → a disabled checkbox.
md.core.ruler.push("task_lists", (state) => {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i]!;
    if (inline.type !== "inline" || tokens[i - 1]!.type !== "paragraph_open" || tokens[i - 2]!.type !== "list_item_open") continue;
    const m = inline.content.match(/^\[([ xX])\]\s+/);
    if (!m || !inline.children?.length) continue;
    const first = inline.children[0]!;
    if (first.type !== "text") continue;
    first.content = first.content.slice(m[0].length);
    const box = new state.Token("html_inline", "", 0);
    box.content = `<input type="checkbox" disabled${m[1] === " " ? "" : " checked"}> `;
    inline.children.unshift(box);
    tokens[i - 2]!.attrJoin("class", "task-item");
  }
});

md.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx]!;
  const src = String(token.attrGet("src") ?? "");
  const alt = token.content.trim() || "image";
  const label = `<span class="cr-image-link-icon" aria-hidden="true">▣</span> ${md.utils.escapeHtml(alt)}`;
  if (!/^https?:\/\//i.test(src)) return `<span class="cr-image-link">${label}</span>`;
  return `<a class="cr-image-link" href="${md.utils.escapeHtml(src)}" title="Open image in browser">${label}</a>`;
};

/**
 * Render a PR description to HTML. GitHub hides HTML comments (bots use
 * them as markers); raw HTML is escaped here, so drop them rather than
 * show them as text.
 */
export function renderPRMarkdown(source: string): string {
  return md.render(source.replace(/<!--[\s\S]*?-->/g, ""));
}
