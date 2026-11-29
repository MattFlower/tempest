import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deriveMcpSessionToken } from "../bun/mcp/mcp-http-server";
import { McpFrontDoor, deriveSessionToken } from "./mcp-front-door";

const WS = "abcdef0123456789";
const AGENT = "agent-1";
const UPSTREAM_TOKEN = "upstream-master-token";

describe("McpFrontDoor", () => {
  let door: McpFrontDoor;
  let upstream: ReturnType<typeof Bun.serve>;
  let seen: Array<{ path: string; auth: string | null; body: any }>;

  const call = (body: unknown, init: { token?: string; path?: string; method?: string } = {}) =>
    fetch(`http://127.0.0.1:${door.port}${init.path ?? `/mcp/${WS}/${AGENT}`}`, {
      method: init.method ?? "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${init.token ?? deriveSessionToken(door.secret, WS, AGENT)}`,
      },
      body: init.method === "GET" ? undefined : JSON.stringify(body),
    });

  beforeEach(() => {
    seen = [];
    upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = await req.json().catch(() => null);
        seen.push({ path: new URL(req.url).pathname, auth: req.headers.get("Authorization"), body });
        if (body?.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "show_markdown" }] } });
        }
        if (body?.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "tempest" } } });
        }
        return Response.json({ jsonrpc: "2.0", id: body?.id, result: { content: [{ type: "text", text: "done" }] } });
      },
    });
    door = new McpFrontDoor();
    door.start();
  });

  afterEach(() => {
    door.stop();
    upstream.stop(true);
  });

  test("derives the same session tokens as the app's MCP server", () => {
    expect(deriveSessionToken("secret", WS, AGENT)).toBe(deriveMcpSessionToken("secret", WS, AGENT));
    expect(deriveSessionToken("secret", WS)).toBe(deriveMcpSessionToken("secret", WS));
  });

  test("rejects callers without the token bound to the route", async () => {
    door.setUpstream({ port: upstream.port!, token: UPSTREAM_TOKEN });
    expect((await call({}, { token: "wrong" })).status).toBe(401);
    // A valid token for another agent's route does not open this one.
    expect((await call({}, { token: deriveSessionToken(door.secret, WS, "agent-2") })).status).toBe(401);
    // The master secret only opens the legacy two-segment route.
    expect((await call({}, { token: door.secret })).status).toBe(401);
    expect((await call({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: door.secret, path: `/mcp/${WS}` })).status).toBe(200);
    expect((await call({}, { path: "/other" })).status).toBe(404);
    expect(seen).toHaveLength(1);
  });

  test("forwards to the app with a token re-derived from the app's secret", async () => {
    door.setUpstream({ port: upstream.port!, token: UPSTREAM_TOKEN });
    const res = await call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "show_markdown" } });
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 5, result: { content: [{ type: "text", text: "done" }] } });
    expect(seen[0]).toMatchObject({
      path: `/mcp/${WS}/${AGENT}`,
      auth: `Bearer ${deriveMcpSessionToken(UPSTREAM_TOKEN, WS, AGENT)}`,
      body: { id: 5, method: "tools/call" },
    });
  });

  test("while the app is closed, tool calls fail as tool errors and discovery is answered from memory", async () => {
    door.setUpstream({ port: upstream.port!, token: UPSTREAM_TOKEN });
    await call({ jsonrpc: "2.0", id: 1, method: "initialize" });
    await call({ jsonrpc: "2.0", id: 2, method: "tools/list" });

    door.setUpstream(null);
    const toolCall = await (await call({ jsonrpc: "2.0", id: 9, method: "tools/call", params: {} })).json();
    expect(toolCall.id).toBe(9);
    expect(toolCall.result.isError).toBeTrue();
    expect(toolCall.result.content[0].text).toContain("Tempest is not running");

    expect(await (await call({ jsonrpc: "2.0", id: 10, method: "tools/list" })).json()).toEqual({
      jsonrpc: "2.0",
      id: 10,
      result: { tools: [{ name: "show_markdown" }] },
    });
    expect((await (await call({ jsonrpc: "2.0", id: 11, method: "initialize" })).json()).result.serverInfo.name).toBe("tempest");
    expect((await call({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect(await (await call({ jsonrpc: "2.0", id: 12, method: "ping" })).json()).toEqual({ jsonrpc: "2.0", id: 12, result: {} });

    // A route the app never answered has nothing remembered.
    const other = await call(
      { jsonrpc: "2.0", id: 13, method: "tools/list" },
      { path: `/mcp/${WS}/agent-2`, token: deriveSessionToken(door.secret, WS, "agent-2") },
    );
    expect((await other.json()).error.message).toContain("Tempest is not running");
  });

  test("an app that disappears without saying so is treated as closed", async () => {
    door.setUpstream({ port: upstream.port!, token: UPSTREAM_TOKEN });
    upstream.stop(true);
    const res = await (await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} })).json();
    expect(res.result.isError).toBeTrue();
  });
});
