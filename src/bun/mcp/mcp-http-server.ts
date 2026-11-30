// ============================================================
// McpHttpServer — MCP Streamable HTTP transport server.
// Runs inside Tempest's Bun process, serving preview and agent-control
// MCP tools to Claude, Codex, and Antigravity sessions.
// Each session connects via /mcp/{workspaceKey}/{agentId} (or legacy
// /mcp/{workspaceKey}) authenticated with a per-session HMAC token.
// ============================================================

import { existsSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { WEBPAGE_PREVIEWS_DIR, MERMAID_DIAGRAMS_DIR, MARKDOWN_PREVIEWS_DIR } from "../config/paths";
import type { ControlService } from "../control/control-service";
import { buildMermaidHTML } from "./mermaid-html-builder";
import { buildMarkdownHTML } from "../markdown/markdown-html-builder";
import {
  AGENT_CONTROL_MCP_INSTRUCTIONS,
  AGENT_CONTROL_MCP_TOOLS,
  callAgentControlMcpTool,
  isAgentControlMcpToolName,
  type AgentControlMcpToolName,
} from "./mcp-agent-control-tools";

const INSTRUCTIONS = `You are running inside Tempest, a developer tool with a pane-based UI. The user can see browser panes alongside their terminal.

When discussing UI designs, frontend layouts, visual architecture, or anything that would be clearer as a visual than as text — proactively use show_webpage to render an HTML preview for the user. This is especially valuable during planning: instead of describing a proposed UI in words, show it. To iterate on the preview, pass the page_id returned by the first call back as page_id on subsequent calls — the same pane reloads with the new content instead of a new pane being spawned.

For flowcharts, sequence diagrams, state machines, ER diagrams, Gantt charts, or any other Mermaid-supported visualization, use show_mermaid_diagram instead of hand-rolling HTML. Iteration works the same way: pass the returned diagram_id back as diagram_id to update in place.

For long-form written content — summaries, design docs, RFC-style explanations, tables, code walkthroughs — use show_markdown to render formatted text. Tempest styles it, syntax-highlights code blocks, and renders any embedded Mermaid. Iteration works the same way: pass the returned markdown_id back to update in place.

You can call these tools multiple times to iterate on a design based on user feedback.

Technical notes:
- show_webpage: use a complete HTML document with inline CSS (no external stylesheets). SVGs, canvas, and standard JS all work. Omit page_id to create; pass the returned id to update.
- show_mermaid_diagram: pass Mermaid source only — Tempest renders it. Omit diagram_id to create; pass the returned id to update.
- show_markdown: pass markdown source only — Tempest renders it to styled HTML. Fenced \`\`\`mermaid blocks render as diagrams. Omit markdown_id to create; pass the returned id to update.`;

const SERVER_INFO = { name: "tempest", version: "0.0.1" };

const SHOW_WEBPAGE_TOOL = {
  name: "show_webpage",
  description:
    "Show HTML content to the user in a browser pane next to the conversation. Prefer this over describing UI designs, layouts, or visual architecture in text. The response returns a page_id — pass it back as the page_id argument on a later call to update the same page in place instead of opening a new pane.",
  inputSchema: {
    type: "object",
    properties: {
      html: {
        type: "string",
        description: "Complete HTML document content (should include <!DOCTYPE html> and all required tags)",
      },
      title: {
        type: "string",
        description: "Title for the browser tab (e.g. 'Login Page Mockup', 'Architecture Diagram')",
      },
      page_id: {
        type: "string",
        description: "Optional. Omit on the first call; pass the page_id returned by a previous call to update that page instead of creating a new one.",
      },
    },
    required: ["html", "title"],
  },
};

const SHOW_MERMAID_DIAGRAM_TOOL = {
  name: "show_mermaid_diagram",
  description:
    "Render a Mermaid diagram in a browser pane next to the conversation. Use for flowcharts, sequence diagrams, state diagrams, ER diagrams, Gantt charts, etc. The response returns a diagram_id — pass it back as the diagram_id argument on a later call to update the same diagram in place instead of opening a new pane.",
  inputSchema: {
    type: "object",
    properties: {
      diagram: {
        type: "string",
        description: "Mermaid source code (e.g. 'graph LR; A-->B'). Do not wrap in ```mermaid fences.",
      },
      title: {
        type: "string",
        description: "Title for the browser tab (e.g. 'Auth Flow', 'State Machine').",
      },
      diagram_id: {
        type: "string",
        description: "Optional. Omit on the first call; pass the diagram_id returned by a previous call to update that diagram instead of creating a new one.",
      },
    },
    required: ["diagram", "title"],
  },
};

const SHOW_MARKDOWN_TOOL = {
  name: "show_markdown",
  description:
    "Render Markdown in a browser pane next to the conversation. Use for design notes, summaries, RFC-style explanations, tables, code walkthroughs, or anything better read as formatted text than as a chat bubble. Fenced ```mermaid blocks render as diagrams. The response returns a markdown_id — pass it back as the markdown_id argument on a later call to update the same document in place instead of opening a new pane.",
  inputSchema: {
    type: "object",
    properties: {
      markdown: {
        type: "string",
        description: "Markdown source. GitHub-flavored. Fenced code blocks get syntax highlighting; ```mermaid blocks render as diagrams.",
      },
      title: {
        type: "string",
        description: "Title for the browser tab (e.g. 'Design Notes', 'Migration Plan').",
      },
      markdown_id: {
        type: "string",
        description: "Optional. Omit on the first call; pass the markdown_id returned by a previous call to update that document instead of creating a new one.",
      },
    },
    required: ["markdown", "title"],
  },
};

// Matches RFC 4122-style UUIDs (any version). Other shapes are rejected to
// prevent path traversal via diagram_id / page_id / markdown_id.
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_AGENT_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Derive a per-session MCP bearer token bound to `(workspaceKey, agentId)`
 * via HMAC-SHA256 so one session cannot spoof another session's agentId or workspace.
 */
export function deriveMcpSessionToken(
  masterSecret: string,
  workspaceKey: string,
  agentId?: string,
): string {
  return createHmac("sha256", masterSecret)
    .update(`${workspaceKey}\0${agentId ?? ""}`)
    .digest("hex");
}

class JsonRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export type McpToolName =
  | "show_webpage"
  | "show_mermaid_diagram"
  | "show_markdown"
  | AgentControlMcpToolName;

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface McpHttpServerOptions {
  /** Override the directory where show_webpage writes HTML previews. Defaults to WEBPAGE_PREVIEWS_DIR. */
  webpagePreviewsDir?: string;
  /** Override the directory where show_mermaid_diagram writes HTML. Defaults to MERMAID_DIAGRAMS_DIR. */
  mermaidDiagramsDir?: string;
  /** Override the directory where show_markdown writes HTML. Defaults to MARKDOWN_PREVIEWS_DIR. */
  markdownPreviewsDir?: string;
  /**
   * Called at tools/list and tools/call time to decide whether a tool is
   * available to the client. Defaults to always-enabled. The callback is
   * invoked per request, so changes to the underlying config (e.g. user
   * toggled a setting) take effect immediately without restarting the server.
   */
  isToolEnabled?: (name: McpToolName) => boolean;
  /** Optional ControlService backing agent-control MCP tools. */
  controlService?: ControlService;
  /** Resolve an MCP workspaceKey back to the workspace's filesystem path. */
  resolveWorkspacePath?: (workspaceKey: string) => string | undefined;
}

export class McpHttpServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private port: number = 0;
  private token: string = "";
  private readonly webpagePreviewsDir: string;
  private readonly mermaidDiagramsDir: string;
  private readonly markdownPreviewsDir: string;
  private readonly isToolEnabled: (name: McpToolName) => boolean;
  private controlService: ControlService | null;
  private resolveWorkspacePath: ((workspaceKey: string) => string | undefined) | null;

  constructor(options: McpHttpServerOptions = {}) {
    this.webpagePreviewsDir = options.webpagePreviewsDir ?? WEBPAGE_PREVIEWS_DIR;
    this.mermaidDiagramsDir = options.mermaidDiagramsDir ?? MERMAID_DIAGRAMS_DIR;
    this.markdownPreviewsDir = options.markdownPreviewsDir ?? MARKDOWN_PREVIEWS_DIR;
    this.isToolEnabled = options.isToolEnabled ?? (() => true);
    this.controlService = options.controlService ?? null;
    this.resolveWorkspacePath = options.resolveWorkspacePath ?? null;
  }

  /**
   * Find the HTML a show_* call rendered, by its page/diagram/markdown id.
   * Files live at `<dir>/<workspaceKey>/<id>.html`; the id is a UUID.
   */
  previewFileFor(kind: "webpage" | "markdown" | "mermaid", id: string): string | undefined {
    if (!UUID_REGEX.test(id)) return undefined;
    const dir =
      kind === "webpage" ? this.webpagePreviewsDir : kind === "mermaid" ? this.mermaidDiagramsDir : this.markdownPreviewsDir;
    let keys: string[];
    try {
      keys = readdirSync(dir);
    } catch {
      return undefined;
    }
    for (const key of keys) {
      const candidate = join(dir, key, `${id}.html`);
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  }

  /** Attach or replace the ControlService + workspace resolver backing agent-control tools. */
  setControlService(
    controlService: ControlService | null,
    resolveWorkspacePath?: (workspaceKey: string) => string | undefined,
  ): void {
    this.controlService = controlService;
    if (resolveWorkspacePath !== undefined) {
      this.resolveWorkspacePath = resolveWorkspacePath;
    }
  }

  /** Called when a show_webpage tool is invoked (create or update). */
  onShowWebpage:
    | ((workspaceKey: string, title: string, filePath: string, pageId: string) => void)
    | null = null;

  /** Called when a show_mermaid_diagram tool is invoked (create or update). */
  onShowMermaidDiagram:
    | ((workspaceKey: string, title: string, filePath: string, diagramId: string) => void)
    | null = null;

  /** Called when a show_markdown tool is invoked (create or update). */
  onShowMarkdown:
    | ((workspaceKey: string, title: string, filePath: string, markdownId: string) => void)
    | null = null;

  getPort(): number {
    return this.port;
  }

  getToken(): string {
    return this.token;
  }

  /** Return the HMAC-bound bearer token for a specific `(workspaceKey, agentId)` session. */
  getSessionToken(workspaceKey: string, agentId?: string): string {
    return deriveMcpSessionToken(this.token, workspaceKey, agentId);
  }

  start(): void {
    const self = this;
    this.token = randomBytes(32).toString("hex");

    this.server = Bun.serve({
      port: 0, // Let OS pick an available port
      hostname: "127.0.0.1",
      async fetch(req: Request, server): Promise<Response> {
        const url = new URL(req.url);
        const pathParts = url.pathname.split("/").filter(Boolean);

        // Expect /mcp/{workspaceKey} or /mcp/{workspaceKey}/{agentId}
        if (pathParts.length < 2 || pathParts.length > 3 || pathParts[0] !== "mcp") {
          return new Response("Not Found", { status: 404 });
        }

        let workspaceKey: string;
        let agentId: string | undefined;
        try {
          workspaceKey = decodeURIComponent(pathParts[1]!);
          if (pathParts.length === 3) {
            agentId = decodeURIComponent(pathParts[2]!);
          }
        } catch {
          return new Response("Bad Request", { status: 400 });
        }

        if (!self.isValidWorkspaceKey(workspaceKey)) {
          return new Response("Bad Request", { status: 400 });
        }
        if (agentId !== undefined && !SAFE_AGENT_ID_REGEX.test(agentId)) {
          return new Response("Bad Request", { status: 400 });
        }

        // Validate bearer token in constant time:
        // - Per-session routes (`/mcp/{workspaceKey}/{agentId}`) strictly require
        //   the HMAC token bound to that exact `(workspaceKey, agentId)` pair so
        //   no session can impersonate another agent.
        // - Legacy 2-segment routes (`/mcp/{workspaceKey}`) accept either the
        //   workspace-bound HMAC token or the master token.
        const auth = req.headers.get("Authorization");
        if (!auth?.startsWith("Bearer ")) {
          return new Response("Unauthorized", { status: 401 });
        }
        const providedToken = auth.slice(7);
        const expectedSessionToken = deriveMcpSessionToken(self.token, workspaceKey, agentId);
        const authorized =
          safeTokenEqual(providedToken, expectedSessionToken)
          || (agentId === undefined && safeTokenEqual(providedToken, self.token));
        if (!authorized) {
          return new Response("Unauthorized", { status: 401 });
        }

        if (req.method === "POST") {
          // Disable Bun's 10s default idle timeout only after auth passes so
          // blocking wait_for_agent and slow create_workspace calls complete cleanly.
          server.timeout(req, 0);
          return self.handlePost(req, workspaceKey, agentId);
        }

        if (req.method === "GET") {
          // We don't support server-initiated SSE streams
          return new Response("Method Not Allowed", { status: 405 });
        }

        if (req.method === "DELETE") {
          // Session termination — just acknowledge
          return new Response(null, { status: 200 });
        }

        return new Response("Method Not Allowed", { status: 405 });
      },
    });

    this.port = this.server?.port ?? 0;
    console.log(`[mcp-http] MCP server listening on http://127.0.0.1:${this.port}`);
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  private jsonRpcResponse(payload: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  private jsonRpcError(id: unknown, code: number, message: string, status = 200): Response {
    return this.jsonRpcResponse(
      {
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code, message },
      },
      status,
    );
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  // JSON-RPC 2.0 allows array params, but MCP always uses object params.
  private normalizeParams(params: unknown): Record<string, unknown> {
    return this.isRecord(params) ? params : {};
  }

  private toJsonRpcError(err: unknown): { code: number; message: string } {
    if (err instanceof JsonRpcError) {
      return { code: err.code, message: err.message };
    }

    if (err instanceof Error) {
      return { code: -32603, message: err.message };
    }

    return { code: -32603, message: String(err) };
  }

  private isValidWorkspaceKey(segment: string): boolean {
    if (!segment) return false;
    if (segment === "." || segment === "..") return false;
    if (segment.includes("/") || segment.includes("\\")) return false;
    if (segment.includes("\0")) return false;
    return true;
  }

  private async handlePost(
    req: Request,
    workspaceKey: string,
    agentId?: string,
  ): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return this.jsonRpcError(null, -32700, "Parse error", 400);
    }

    if (Array.isArray(body)) {
      return this.jsonRpcError(null, -32600, "Batch requests are not supported", 400);
    }

    if (!this.isRecord(body)) {
      return this.jsonRpcError(null, -32600, "Invalid Request", 400);
    }

    const id = body.id;
    const method = body.method;
    const params = this.normalizeParams(body.params);

    if (typeof method !== "string" || method.length === 0) {
      return this.jsonRpcError(id ?? null, -32600, "Invalid Request", 400);
    }

    // Notifications (no id) — accept
    if (id === undefined || id === null) {
      return new Response(null, { status: 202 });
    }

    try {
      const result = await this.handleRequest(method, params, workspaceKey, agentId, req.signal);
      return this.jsonRpcResponse({ jsonrpc: "2.0", id, result }, 200);
    } catch (err) {
      const parsedError = this.toJsonRpcError(err);
      return this.jsonRpcError(id, parsedError.code, parsedError.message, 200);
    }
  }

  private async handleRequest(
    method: string,
    params: Record<string, unknown>,
    workspaceKey: string,
    agentId?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const hasAgentControl =
          this.controlService !== null
          && AGENT_CONTROL_MCP_TOOLS.some((t) => this.isToolEnabled(t.name));
        return {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: hasAgentControl
            ? `${INSTRUCTIONS}\n${AGENT_CONTROL_MCP_INSTRUCTIONS}`
            : INSTRUCTIONS,
        };
      }

      case "tools/list": {
        // Filter by the caller's enabled-tools predicate so settings toggles
        // take effect at the next tools/list call (sessions issue one per
        // launch; in-flight sessions keep their cached list).
        const all: Array<[McpToolName, unknown]> = [
          ["show_webpage", SHOW_WEBPAGE_TOOL],
          ["show_mermaid_diagram", SHOW_MERMAID_DIAGRAM_TOOL],
          ["show_markdown", SHOW_MARKDOWN_TOOL],
        ];
        if (this.controlService) {
          for (const tool of AGENT_CONTROL_MCP_TOOLS) {
            all.push([tool.name, tool]);
          }
        }
        return { tools: all.filter(([name]) => this.isToolEnabled(name)).map(([, t]) => t) };
      }

      case "tools/call": {
        const toolName = (params as { name?: string }).name;
        // If a tool was disabled mid-session (agent has it cached in its
        // tool list), refuse cleanly so the model gets feedback instead of
        // running a side-effect the user just turned off.
        if (
          toolName === "show_webpage"
          || toolName === "show_mermaid_diagram"
          || toolName === "show_markdown"
          || isAgentControlMcpToolName(toolName)
        ) {
          if (!this.isToolEnabled(toolName)) {
            return {
              content: [
                {
                  type: "text",
                  text: `Tool ${toolName} is disabled in Tempest settings.`,
                },
              ],
              isError: true,
            };
          }
        }
        if (toolName === "show_webpage") {
          return this.handleShowWebpage(params, workspaceKey);
        }
        if (toolName === "show_mermaid_diagram") {
          return this.handleShowMermaidDiagram(params, workspaceKey);
        }
        if (toolName === "show_markdown") {
          return this.handleShowMarkdown(params, workspaceKey);
        }
        if (isAgentControlMcpToolName(toolName)) {
          if (!this.controlService) {
            return {
              content: [{ type: "text", text: `Agent control is not available in this server instance.` }],
              isError: true,
            };
          }
          const rawArgs = this.normalizeParams((params as { arguments?: unknown }).arguments);
          const workspacePath = this.resolveWorkspacePath?.(workspaceKey);
          return callAgentControlMcpTool(this.controlService, toolName, rawArgs, {
            workspacePath,
            agentId,
            signal,
          });
        }
        return { content: [{ type: "text", text: `Unknown tool: ${toolName}` }], isError: true };
      }

      case "ping":
        return {};

      default:
        throw new JsonRpcError(-32601, `Method not found: ${method}`);
    }
  }

  private async handleShowWebpage(
    params: Record<string, unknown>,
    workspaceKey: string,
  ): Promise<unknown> {
    const args = this.normalizeParams((params as { arguments?: unknown }).arguments);
    if (typeof args.html !== "string" || typeof args.title !== "string") {
      return {
        content: [{ type: "text", text: "show_webpage requires string arguments 'html' and 'title'." }],
        isError: true,
      };
    }

    // Only accept a caller-supplied page_id if it matches UUID shape.
    // Anything else (missing, wrong shape, path-traversal attempt) → mint a
    // fresh UUID. This keeps the filename a trusted, bounded token.
    const pageId =
      typeof args.page_id === "string" && UUID_REGEX.test(args.page_id)
        ? args.page_id
        : crypto.randomUUID();

    try {
      const previewDir = join(this.webpagePreviewsDir, workspaceKey);
      await mkdir(previewDir, { recursive: true });

      const filePath = join(previewDir, `${pageId}.html`);
      await Bun.write(filePath, args.html);

      this.onShowWebpage?.(workspaceKey, args.title, filePath, pageId);

      return {
        content: [
          {
            type: "text",
            text: `Webpage displayed. page_id: ${pageId} — pass this back as page_id on a later call to update the same page instead of opening a new pane.`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Failed to show webpage: ${err}` }],
        isError: true,
      };
    }
  }

  private async handleShowMermaidDiagram(
    params: Record<string, unknown>,
    workspaceKey: string,
  ): Promise<unknown> {
    const args = this.normalizeParams((params as { arguments?: unknown }).arguments);
    if (typeof args.diagram !== "string" || typeof args.title !== "string") {
      return {
        content: [{ type: "text", text: "show_mermaid_diagram requires string arguments 'diagram' and 'title'." }],
        isError: true,
      };
    }

    // Only accept a caller-supplied diagram_id if it matches UUID shape.
    // Anything else (missing, wrong shape, path-traversal attempt) → mint a
    // fresh UUID. This keeps the filename a trusted, bounded token.
    const diagramId =
      typeof args.diagram_id === "string" && UUID_REGEX.test(args.diagram_id)
        ? args.diagram_id
        : crypto.randomUUID();

    try {
      const diagramDir = join(this.mermaidDiagramsDir, workspaceKey);
      await mkdir(diagramDir, { recursive: true });

      const filePath = join(diagramDir, `${diagramId}.html`);
      const html = buildMermaidHTML(args.diagram, args.title);
      await Bun.write(filePath, html);

      this.onShowMermaidDiagram?.(workspaceKey, args.title, filePath, diagramId);

      return {
        content: [
          {
            type: "text",
            text: `Diagram displayed. diagram_id: ${diagramId} — pass this back as diagram_id on a later call to update the same diagram instead of opening a new pane.`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Failed to show mermaid diagram: ${err}` }],
        isError: true,
      };
    }
  }

  private async handleShowMarkdown(
    params: Record<string, unknown>,
    workspaceKey: string,
  ): Promise<unknown> {
    const args = this.normalizeParams((params as { arguments?: unknown }).arguments);
    if (typeof args.markdown !== "string" || typeof args.title !== "string") {
      return {
        content: [{ type: "text", text: "show_markdown requires string arguments 'markdown' and 'title'." }],
        isError: true,
      };
    }

    // Same UUID-validated id → filename strategy as the sibling tools: a
    // caller-supplied markdown_id must match UUID shape, otherwise we mint
    // a fresh one so the filename stays a trusted, bounded token.
    const markdownId =
      typeof args.markdown_id === "string" && UUID_REGEX.test(args.markdown_id)
        ? args.markdown_id
        : crypto.randomUUID();

    try {
      const previewDir = join(this.markdownPreviewsDir, workspaceKey);
      await mkdir(previewDir, { recursive: true });

      const filePath = join(previewDir, `${markdownId}.html`);
      const html = buildMarkdownHTML(args.markdown);
      await Bun.write(filePath, html);

      this.onShowMarkdown?.(workspaceKey, args.title, filePath, markdownId);

      return {
        content: [
          {
            type: "text",
            text: `Markdown displayed. markdown_id: ${markdownId} — pass this back as markdown_id on a later call to update the same document instead of opening a new pane.`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Failed to show markdown: ${err}` }],
        isError: true,
      };
    }
  }
}
