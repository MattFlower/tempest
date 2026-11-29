import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ControlError,
  ControlExitCode,
  type ControlDiscoveryInfo,
} from "../bun/control/types";

export interface CallerContext {
  agentId?: string;
  workspacePath?: string;
  cwd: string;
}

export type ControlTransport = (
  path: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; json: () => Promise<any> }>;

export function resolveDiscoveryCandidates(
  env: Record<string, string | undefined> = process.env,
): ControlDiscoveryInfo[] {
  const explicit = env.TEMPEST_CONTROL_INFO?.trim();
  const configDir = env.TEMPEST_CONFIG_DIR?.trim() || join(homedir(), ".config", "tempest");
  const paths = explicit
    ? [explicit, join(configDir, "control.json")]
    : [join(configDir, "control.json")];

  const found: ControlDiscoveryInfo[] = [];
  const seenSockets = new Set<string>();

  for (const filePath of paths) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as Partial<ControlDiscoveryInfo>;
      if (
        typeof parsed?.socketPath === "string" &&
        parsed.socketPath.length > 0 &&
        typeof parsed?.token === "string" &&
        parsed.token.length > 0
      ) {
        if (seenSockets.has(parsed.socketPath)) continue;
        seenSockets.add(parsed.socketPath);
        found.push({
          socketPath: parsed.socketPath,
          token: parsed.token,
          pid: typeof parsed.pid === "number" ? parsed.pid : 0,
          startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
        });
      }
    } catch {
      // Try next candidate
    }
  }

  if (found.length === 0) {
    throw new ControlError(
      503,
      "tempest_not_running",
      "Could not connect to Tempest control API (is Tempest running?).",
      ControlExitCode.Error,
    );
  }
  return found;
}

export function resolveDiscoveryInfo(
  env: Record<string, string | undefined> = process.env,
): ControlDiscoveryInfo {
  return resolveDiscoveryCandidates(env)[0]!;
}

export function createUnixSocketTransport(socketPath: string): ControlTransport {
  return async (path, init) => {
    try {
      const response = await fetch(`http://localhost${path}`, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        // Bun-specific fetch option for Unix domain sockets.
        unix: socketPath,
      } as RequestInit & { unix: string });
      return {
        status: response.status,
        json: () => response.json(),
      };
    } catch (err: any) {
      throw new ControlError(
        503,
        "connection_failed",
        `Failed to reach Tempest control socket (${socketPath}): ${err?.message ?? String(err)}`,
        ControlExitCode.Error,
      );
    }
  };
}

export class ControlClient {
  private token: string;
  private transport: ControlTransport;
  private readonly fallbackCandidates: Array<{ token: string; transport: ControlTransport }>;
  private readonly caller: CallerContext;

  constructor(params: {
    token: string;
    transport: ControlTransport;
    caller: CallerContext;
    fallbackCandidates?: Array<{ token: string; transport: ControlTransport }>;
  }) {
    this.token = params.token;
    this.transport = params.transport;
    this.fallbackCandidates = params.fallbackCandidates ?? [];
    this.caller = params.caller;
  }

  static fromEnv(
    env: Record<string, string | undefined> = process.env,
    cwd: string = process.cwd(),
  ): ControlClient {
    const candidates = resolveDiscoveryCandidates(env);
    const primary = candidates[0]!;
    const fallbacks = candidates.slice(1).map((c) => ({
      token: c.token,
      transport: createUnixSocketTransport(c.socketPath),
    }));
    return new ControlClient({
      token: primary.token,
      transport: createUnixSocketTransport(primary.socketPath),
      fallbackCandidates: fallbacks,
      caller: {
        agentId: env.TEMPEST_AGENT_ID?.trim() || undefined,
        workspacePath: env.TEMPEST_WORKSPACE_PATH?.trim() || undefined,
        cwd,
      },
    });
  }

  private buildHeaders(token: string, hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "X-Tempest-Header-Encoding": "uri",
      "X-Tempest-Caller-Cwd": encodeURIComponent(this.caller.cwd),
    };
    if (this.caller.agentId) {
      headers["X-Tempest-Caller-Id"] = this.caller.agentId;
    }
    if (this.caller.workspacePath) {
      headers["X-Tempest-Caller-Workspace"] = encodeURIComponent(this.caller.workspacePath);
    }
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  async request<T = any>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    let res: { status: number; json: () => Promise<any> };

    try {
      res = await this.transport(path, {
        method,
        headers: this.buildHeaders(this.token, bodyStr !== undefined),
        body: bodyStr,
      });
    } catch (err) {
      // If a stale `control-<pid>.json` fails to connect, fall back to any
      // remaining discovery candidates (e.g. `control.json`).
      if (
        !(err instanceof ControlError) ||
        err.code !== "connection_failed" ||
        this.fallbackCandidates.length === 0
      ) {
        throw err;
      }

      let lastErr: unknown = err;
      let connected: { status: number; json: () => Promise<any> } | null = null;
      while (this.fallbackCandidates.length > 0) {
        const next = this.fallbackCandidates.shift()!;
        try {
          connected = await next.transport(path, {
            method,
            headers: this.buildHeaders(next.token, bodyStr !== undefined),
            body: bodyStr,
          });
          this.token = next.token;
          this.transport = next.transport;
          break;
        } catch (fallbackErr) {
          lastErr = fallbackErr;
        }
      }
      if (!connected) throw lastErr;
      res = connected;
    }
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new ControlError(
        res.status,
        "invalid_response",
        `Unexpected non-JSON response from Tempest (HTTP ${res.status})`,
        ControlExitCode.Error,
      );
    }

    if (!data?.ok) {
      throw new ControlError(
        res.status,
        typeof data?.code === "string" ? data.code : "request_failed",
        typeof data?.error === "string" ? data.error : `Request failed (HTTP ${res.status})`,
        typeof data?.exitCode === "number" ? data.exitCode : ControlExitCode.Error,
      );
    }

    return data as T;
  }
}
