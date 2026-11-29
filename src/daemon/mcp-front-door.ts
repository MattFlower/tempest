import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// The MCP endpoint agents are given when they start. It lives in the daemon
// so the address and token an agent holds stay valid for as long as the
// agent does, across any number of app launches.
//
// It is a front door, not an MCP server: it checks the caller's token, then
// forwards the request unchanged to the running app's MCP server, which owns
// every tool. While no app is connected it answers just enough for an agent
// to carry on: tool calls get an ordinary tool error, and `initialize` /
// `tools/list` are answered from what the app last said on that route.

const SAFE_AGENT_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CACHED_ROUTES = 256;

const CLOSED_MESSAGE =
  "Tempest is not running, so its tools are unavailable. They work again as soon as Tempest is reopened; this session keeps running in the meantime.";

/** Must match `deriveMcpSessionToken` in src/bun/mcp/mcp-http-server.ts. */
export function deriveSessionToken(masterSecret: string, workspaceKey: string, agentId?: string): string {
  return createHmac("sha256", masterSecret).update(`${workspaceKey}\0${agentId ?? ""}`).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf-8");
  const bb = Buffer.from(b, "utf-8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function isValidWorkspaceKey(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return false;
  return !segment.includes("/") && !segment.includes("\\") && !segment.includes("\0");
}

export interface McpUpstream {
  /** Loopback port of the app's MCP server. */
  port: number;
  /** That server's master token; per-session tokens are re-derived from it. */
  token: string;
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export class McpFrontDoor {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private upstream: McpUpstream | null = null;
  /** Last successful `initialize` / `tools/list` result per route. */
  private cache = new Map<string, unknown>();
  readonly secret = randomBytes(32).toString("hex");

  get port(): number {
    return this.server?.port ?? 0;
  }

  setUpstream(upstream: McpUpstream | null): void {
    this.upstream = upstream;
  }

  start(): void {
    const self = this;
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req, server): Promise<Response> {
        const url = new URL(req.url);
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length < 2 || parts.length > 3 || parts[0] !== "mcp") {
          return new Response("Not Found", { status: 404 });
        }
        let workspaceKey: string;
        let agentId: string | undefined;
        try {
          workspaceKey = decodeURIComponent(parts[1]!);
          if (parts.length === 3) agentId = decodeURIComponent(parts[2]!);
        } catch {
          return new Response("Bad Request", { status: 400 });
        }
        if (!isValidWorkspaceKey(workspaceKey)) return new Response("Bad Request", { status: 400 });
        if (agentId !== undefined && !SAFE_AGENT_ID_REGEX.test(agentId)) {
          return new Response("Bad Request", { status: 400 });
        }

        // Same rule as the app's server: per-session routes need the token
        // bound to that exact route; the legacy two-segment route also
        // accepts the master secret.
        const auth = req.headers.get("Authorization");
        if (!auth?.startsWith("Bearer ")) return new Response("Unauthorized", { status: 401 });
        const provided = auth.slice(7);
        const authorized =
          safeEqual(provided, deriveSessionToken(self.secret, workspaceKey, agentId)) ||
          (agentId === undefined && safeEqual(provided, self.secret));
        if (!authorized) return new Response("Unauthorized", { status: 401 });

        // Blocking tools (wait_for_agent) hold a request open for minutes.
        server.timeout(req, 0);
        const body = req.method === "POST" ? await req.text() : undefined;
        return self.forward(req, url.pathname, workspaceKey, agentId, body);
      },
    });
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  private async forward(
    req: Request,
    pathname: string,
    workspaceKey: string,
    agentId: string | undefined,
    body: string | undefined,
  ): Promise<Response> {
    const upstream = this.upstream;
    let rpc: { id?: unknown; method?: unknown } | null = null;
    if (body !== undefined) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rpc = parsed;
      } catch {
        // Let the app report the parse error, if it is there.
      }
    }

    if (upstream) {
      try {
        const headers = new Headers(req.headers);
        headers.delete("host");
        headers.delete("content-length");
        headers.set(
          "Authorization",
          `Bearer ${deriveSessionToken(upstream.token, workspaceKey, agentId)}`,
        );
        const res = await fetch(`http://127.0.0.1:${upstream.port}${pathname}`, {
          method: req.method,
          headers,
          body,
          signal: req.signal,
        });
        const text = await res.text();
        if (res.ok && rpc && (rpc.method === "initialize" || rpc.method === "tools/list")) {
          this.remember(pathname, rpc.method, text);
        }
        const responseHeaders = new Headers();
        const contentType = res.headers.get("Content-Type");
        if (contentType) responseHeaders.set("Content-Type", contentType);
        return new Response(text.length > 0 ? text : null, {
          status: res.status,
          headers: responseHeaders,
        });
      } catch {
        // The app went away (possibly mid-call). Answer as if it were closed.
      }
    }

    return this.answerWhileClosed(req.method, pathname, rpc);
  }

  private remember(pathname: string, method: string, responseText: string): void {
    try {
      const parsed = JSON.parse(responseText) as { result?: unknown };
      if (parsed?.result === undefined) return;
      const key = `${pathname}\0${method}`;
      this.cache.delete(key);
      this.cache.set(key, parsed.result);
      if (this.cache.size > MAX_CACHED_ROUTES) {
        this.cache.delete(this.cache.keys().next().value as string);
      }
    } catch {
      // Not JSON: nothing to keep.
    }
  }

  private answerWhileClosed(
    httpMethod: string,
    pathname: string,
    rpc: { id?: unknown; method?: unknown } | null,
  ): Response {
    if (httpMethod === "DELETE") return new Response(null, { status: 200 });
    if (httpMethod !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (!rpc || typeof rpc.method !== "string") {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: CLOSED_MESSAGE } });
    }
    // Notifications expect no reply.
    if (rpc.id === undefined || rpc.id === null) return new Response(null, { status: 202 });

    if (rpc.method === "tools/call") {
      return json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: CLOSED_MESSAGE }], isError: true },
      });
    }
    if (rpc.method === "ping") return json({ jsonrpc: "2.0", id: rpc.id, result: {} });

    const cached = this.cache.get(`${pathname}\0${rpc.method}`);
    if (cached !== undefined) return json({ jsonrpc: "2.0", id: rpc.id, result: cached });
    return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: CLOSED_MESSAGE } });
  }
}
