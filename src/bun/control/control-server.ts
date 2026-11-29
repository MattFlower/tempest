import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { TEMPEST_DIR } from "../config/paths";
import type { ControlService } from "./control-service";
import {
  ControlError,
  ControlExitCode,
  type AgentKind,
  type ControlDiscoveryInfo,
  type WaitTarget,
} from "./types";

const MAX_UNIX_SOCKET_PATH_BYTES = 96;
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

export interface ControlServerOptions {
  /** Override the Unix socket path (defaults to `<stateDir>/run/ctrl-<pid>.sock`). */
  socketPath?: string;
  /** Override the config dir where `control-<pid>.json` and `control.json` are written. */
  stateDir?: string;
  /** Override the bearer token (primarily for deterministic tests). */
  token?: string;
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function writePrivateJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but belongs to another user.
    return err?.code === "EPERM";
  }
}

/**
 * Create and strictly verify that `dirPath` is a real directory (not a symlink),
 * owned by the current user, and accessible only by the owner (0700). Fails closed
 * on any mismatch so another local user cannot hijack a socket directory.
 */
function ensurePrivateSocketDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  let st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to bind control socket in non-directory/symlink path: ${dirPath}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(
      `Refusing to bind control socket in directory owned by uid ${st.uid} (expected ${process.getuid()}): ${dirPath}`,
    );
  }
  if ((st.mode & 0o077) !== 0) {
    chmodSync(dirPath, 0o700);
    st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o077) !== 0) {
      throw new Error(`Control socket directory permissions are not 0700: ${dirPath}`);
    }
  }
}

function resolveDefaultSocketPath(stateDir: string): string {
  const preferred = join(stateDir, "run", `ctrl-${process.pid}.sock`);
  if (Buffer.byteLength(preferred, "utf-8") <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return preferred;
  }
  if (typeof process.getuid === "function") {
    return `/tmp/tempest-${process.getuid()}/ctrl-${process.pid}.sock`;
  }
  return preferred;
}

export class ControlHttpServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly service: ControlService;
  private readonly socketPath: string;
  private readonly stateDir: string;
  private readonly pidInfoPath: string;
  private readonly defaultInfoPath: string;
  private token: string;

  constructor(service: ControlService, options: ControlServerOptions = {}) {
    this.service = service;
    this.stateDir = options.stateDir ?? TEMPEST_DIR;
    this.socketPath = options.socketPath ?? resolveDefaultSocketPath(this.stateDir);
    this.pidInfoPath = join(this.stateDir, `control-${process.pid}.json`);
    this.defaultInfoPath = join(this.stateDir, "control.json");
    this.token = options.token ?? randomBytes(32).toString("hex");
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  getToken(): string {
    return this.token;
  }

  getInfoFilePath(): string {
    return this.pidInfoPath;
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  start(): ControlDiscoveryInfo {
    if (this.server) {
      this.stop();
    }

    const socketDir = dirname(this.socketPath);
    ensurePrivateSocketDir(socketDir);

    // Prune stale control-<dead-pid>.json and ctrl-<dead-pid>.sock files left by crashes.
    this.pruneStaleFiles(socketDir);

    try {
      const existing = lstatSync(this.socketPath);
      if (existing.isDirectory()) {
        throw new Error(`Control socket path is a directory: ${this.socketPath}`);
      }
      unlinkSync(this.socketPath);
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
    }

    this.server = Bun.serve({
      unix: this.socketPath,
      fetch: (req, server) => {
        // Disable Bun's 10s default per-request idle timeout so slow workspace
        // prepare scripts or Codex hook probes do not get dropped mid-flight.
        server.timeout(req, 0);
        return this.handleRequest(req);
      },
    });

    chmodSync(this.socketPath, 0o600);

    const info: ControlDiscoveryInfo = {
      socketPath: this.socketPath,
      token: this.token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };

    writePrivateJsonAtomic(this.pidInfoPath, info);
    writePrivateJsonAtomic(this.defaultInfoPath, info);

    console.log(`[control] Local control API listening on ${this.socketPath}`);
    return info;
  }

  private pruneStaleFiles(socketDir: string): void {
    try {
      if (existsSync(this.stateDir)) {
        for (const entry of readdirSync(this.stateDir)) {
          const match = entry.match(/^control-(\d+)\.json$/);
          if (!match) continue;
          const pid = Number(match[1]);
          if (pid === process.pid || isPidAlive(pid)) continue;
          try {
            unlinkSync(join(this.stateDir, entry));
          } catch {
            // Ignore race if another instance removed it
          }
        }
      }
    } catch {
      // Best-effort cleanup
    }

    try {
      if (existsSync(socketDir)) {
        for (const entry of readdirSync(socketDir)) {
          const match = entry.match(/^ctrl-(\d+)\.sock$/);
          if (!match) continue;
          const pid = Number(match[1]);
          if (pid === process.pid || isPidAlive(pid)) continue;
          try {
            unlinkSync(join(socketDir, entry));
          } catch {
            // Ignore race
          }
        }
      }
    } catch {
      // Best-effort cleanup
    }
  }

  stop(): void {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }

    for (const file of [this.socketPath, this.pidInfoPath]) {
      try {
        unlinkSync(file);
      } catch {
        // Already removed
      }
    }

    // Only remove the shared `control.json` pointer if it still points to this PID.
    try {
      if (existsSync(this.defaultInfoPath)) {
        const parsed = JSON.parse(readFileSync(this.defaultInfoPath, "utf-8"));
        if (parsed?.pid === process.pid) {
          unlinkSync(this.defaultInfoPath);
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  /**
   * Public HTTP request dispatcher. Also called directly in unit tests where
   * outbound Unix sockets are sandboxed.
   */
  async handleRequest(req: Request): Promise<Response> {
    if (!this.checkAuth(req)) {
      return Response.json(
        { ok: false, code: "unauthorized", error: "Unauthorized", exitCode: ControlExitCode.Error },
        { status: 401 },
      );
    }

    const url = new URL(req.url);
    const path = url.pathname;
    const uriEncodedHeaders = req.headers.get("X-Tempest-Header-Encoding") === "uri";
    const callerAgentId = req.headers.get("X-Tempest-Caller-Id")?.trim() || undefined;
    let callerWorkspace: string | undefined;
    let callerCwd: string | undefined;

    try {
      callerWorkspace = decodeHeaderValue(req.headers.get("X-Tempest-Caller-Workspace"), uriEncodedHeaders);
      callerCwd = decodeHeaderValue(req.headers.get("X-Tempest-Caller-Cwd"), uriEncodedHeaders);
      if (path === "/v1/health" && req.method === "GET") {
        return Response.json({ ok: true, pid: process.pid });
      }

      if (path === "/v1/repos" && req.method === "GET") {
        return Response.json({ ok: true, repos: this.service.listRepos() });
      }

      if (path === "/v1/workspaces" && req.method === "GET") {
        const repo = url.searchParams.get("repo") ?? undefined;
        return Response.json({ ok: true, workspaces: this.service.listWorkspaces(repo) });
      }

      if (path === "/v1/workspaces" && req.method === "POST") {
        const body = await this.readJsonObject(req);
        const result = await this.service.createWorkspace({
          name: asString(body.name) ?? "",
          repo: asString(body.repo),
          callerWorkspace: asString(body.callerWorkspace) ?? callerWorkspace,
          cwdFallback: asString(body.cwd) ?? callerCwd,
          branch: asString(body.branch),
          useExistingBranch: asBoolean(body.useExistingBranch),
          agent: asString(body.agent) as AgentKind | undefined,
          prompt: asString(body.prompt),
          model: asString(body.model),
          effort: asString(body.effort),
          planMode: asBoolean(body.planMode),
          label: asString(body.label),
          focus: asBoolean(body.focus),
          fromAgentId: asString(body.fromAgentId) ?? callerAgentId,
          noHeader: asBoolean(body.noHeader),
        });
        return Response.json({ ok: true, ...result }, { status: 201 });
      }

      if (path === "/v1/agents" && req.method === "GET") {
        const workspace = url.searchParams.get("workspace") ?? undefined;
        const all = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
        const agents = this.service.listAgents({
          workspace: workspace ?? (all ? undefined : callerWorkspace),
          cwdFallback: all ? undefined : callerCwd,
          all,
        });
        return Response.json({ ok: true, agents });
      }

      if (path === "/v1/agents/whoami" && req.method === "GET") {
        const info = this.service.whoami({
          callerAgentId,
          callerWorkspace,
          cwdFallback: callerCwd,
        });
        return Response.json({ ok: true, ...info });
      }

      if (path === "/v1/agents/inbox" && req.method === "GET") {
        if (!callerAgentId) {
          throw new ControlError(
            400,
            "no_caller_context",
            "Inbox lookup without an agent ID requires caller agent context (TEMPEST_AGENT_ID not set)",
          );
        }
        const limit = parseOptionalLimitParam(url.searchParams.get("limit"));
        const pendingOnly =
          url.searchParams.get("pending") === "1" || url.searchParams.get("pending") === "true";
        const result = this.service.getAgentMessages({
          targetId: callerAgentId,
          limit,
          pendingOnly,
        });
        return Response.json({ ok: true, ...result });
      }

      if (path === "/v1/agents/launch" && req.method === "POST") {
        const body = await this.readJsonObject(req);
        const result = await this.service.launchAgent({
          agent: asString(body.agent) as AgentKind,
          prompt: asString(body.prompt),
          workspace: asString(body.workspace) ?? callerWorkspace,
          cwdFallback: asString(body.cwd) ?? callerCwd,
          model: asString(body.model),
          effort: asString(body.effort),
          planMode: asBoolean(body.planMode),
          label: asString(body.label),
          focus: asBoolean(body.focus),
          fromAgentId: asString(body.fromAgentId) ?? callerAgentId,
          noHeader: asBoolean(body.noHeader),
        });
        return Response.json({ ok: true, agent: result }, { status: 201 });
      }

      if (path === "/v1/agents/reply" && req.method === "POST") {
        const body = await this.readJsonObject(req);
        const message = asString(body.message);
        if (message === undefined) {
          throw new ControlError(400, "invalid_request", "message is required");
        }
        const result = await this.service.replyToSender({
          callerAgentId: asString(body.fromAgentId) ?? callerAgentId,
          message,
          noHeader: asBoolean(body.noHeader),
          now: asBoolean(body.now),
        });
        return Response.json({ ok: true, ...result });
      }

      // Per-agent routes: /v1/agents/:id/(send|read|wait|messages)
      const agentRoute = path.match(/^\/v1\/agents\/([^/]+)\/(send|read|wait|messages)$/);
      if (agentRoute) {
        let targetId: string;
        try {
          targetId = decodeURIComponent(agentRoute[1]!);
        } catch {
          throw new ControlError(400, "invalid_request", "Invalid URL encoding in agent ID");
        }
        const action = agentRoute[2]!;

        if (action === "send" && req.method === "POST") {
          const body = await this.readJsonObject(req);
          const message = asString(body.message);
          if (message === undefined) {
            throw new ControlError(400, "invalid_request", "message is required");
          }
          const result = await this.service.sendAgentMessage({
            targetId,
            message,
            fromAgentId: asString(body.fromAgentId) ?? callerAgentId,
            noHeader: asBoolean(body.noHeader),
            raw: asBoolean(body.raw),
            now: asBoolean(body.now),
            enter: asBoolean(body.enter),
          });
          return Response.json({ ok: true, ...result });
        }

        if (action === "read" && req.method === "GET") {
          const linesParam = url.searchParams.get("lines");
          const lines = linesParam !== null ? Number(linesParam) : undefined;
          if (lines !== undefined && (!Number.isFinite(lines) || lines < 1)) {
            throw new ControlError(400, "invalid_request", "lines must be a positive integer");
          }
          const raw = url.searchParams.get("raw") === "1" || url.searchParams.get("raw") === "true";
          const result = await this.service.readAgentOutput({
            targetId,
            lines,
            raw,
          });
          return Response.json({ ok: true, ...result });
        }

        if (action === "messages" && req.method === "GET") {
          const limit = parseOptionalLimitParam(url.searchParams.get("limit"));
          const pendingOnly =
            url.searchParams.get("pending") === "1" || url.searchParams.get("pending") === "true";
          const result = this.service.getAgentMessages({
            targetId,
            limit,
            pendingOnly,
          });
          return Response.json({ ok: true, ...result });
        }

        if (action === "wait" && req.method === "POST") {
          const body = await this.readJsonObject(req, true);
          const waitForRaw = asString(body.waitFor);
          if (
            waitForRaw !== undefined &&
            waitForRaw !== "any" &&
            waitForRaw !== "idle" &&
            waitForRaw !== "needs_input" &&
            waitForRaw !== "exit" &&
            waitForRaw !== "message"
          ) {
            throw new ControlError(
              400,
              "invalid_request",
              `Invalid waitFor '${waitForRaw}'. Expected one of: any, idle, needs_input, exit, message`,
            );
          }
          const sliceMs = typeof body.sliceMs === "number" && Number.isFinite(body.sliceMs)
            ? body.sliceMs
            : undefined;
          const result = await this.service.waitAgent({
            targetId,
            callerAgentId,
            waitFor: waitForRaw as WaitTarget | undefined,
            sliceMs,
            signal: req.signal,
          });
          return Response.json({ ok: true, ...result });
        }
      }

      return Response.json(
        { ok: false, code: "not_found", error: `Not found: ${req.method} ${path}`, exitCode: ControlExitCode.Error },
        { status: 404 },
      );
    } catch (err) {
      if (err instanceof ControlError) {
        return Response.json(
          {
            ok: false,
            code: err.code,
            error: err.message,
            exitCode: err.exitCode,
          },
          { status: err.status },
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error("[control] Unhandled request error:", err);
      return Response.json(
        { ok: false, code: "internal_error", error: message, exitCode: ControlExitCode.Error },
        { status: 500 },
      );
    }
  }

  private checkAuth(req: Request): boolean {
    const auth = req.headers.get("Authorization");
    if (!auth?.startsWith("Bearer ")) return false;
    return safeTokenEqual(auth.slice(7), this.token);
  }

  private async readBoundedText(req: Request): Promise<string> {
    const contentLengthHeader = req.headers.get("Content-Length");
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
        throw new ControlError(413, "payload_too_large", "Request body exceeds maximum size");
      }
    }

    if (!req.body) return "";

    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_REQUEST_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          throw new ControlError(413, "payload_too_large", "Request body exceeds maximum size");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    if (chunks.length === 0) return "";
    if (chunks.length === 1) return new TextDecoder().decode(chunks[0]!);
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }

  private async readJsonObject(
    req: Request,
    allowEmpty = false,
  ): Promise<Record<string, unknown>> {
    const text = await this.readBoundedText(req);
    if (!text.trim()) {
      if (allowEmpty) return {};
      throw new ControlError(400, "invalid_json", "Request body must be a JSON object");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ControlError(400, "invalid_json", "Invalid JSON body");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ControlError(400, "invalid_json", "Request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  }
}

function decodeHeaderValue(raw: string | null, uriEncoded: boolean): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!uriEncoded) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    throw new ControlError(400, "invalid_request", "Invalid URI encoding in caller context header");
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function parseOptionalLimitParam(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new ControlError(400, "invalid_request", "limit must be an integer between 1 and 100");
  }
  return parsed;
}
