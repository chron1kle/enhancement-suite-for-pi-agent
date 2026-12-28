import http from "node:http";
import type { IpcAction } from "./types.ts";

const ACTIONS = new Set<IpcAction>([
  "subtree",
  "bind",
  "unbind",
  "model",
  "delegate",
  "status",
  "steer",
  "abort",
  "history",
  "answer",
  "advisory_steer",
  "context_guidance",
  "ui_notice",
  "policy_action",
  "session_report",
]);

/** Human-friendly route aliases mapped to the generic `ui_notice` IPC action. */
const UI_NOTICE_ROUTES = new Set(["ipc/ui-notice", "ui-notice", "ui_notice"]);

/** Human-friendly route aliases mapped to the generic `policy_action` IPC action. */
const POLICY_ACTION_ROUTES = new Set(["ipc/policy-action", "policy-action", "policy_action"]);

export class IpcForbiddenError extends Error {
  readonly status = 403;
}

export interface IpcDispatch {
  (
    caller: string,
    action: IpcAction,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

interface IpcResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** Loopback-only, bearer-authenticated control surface for worker sessions. */
export class DelegationIpcServer {
  private startPromise?: Promise<string>;
  private server?: http.Server;
  private url?: string;

  constructor(
    private readonly resolveCaller: (token: string) => string | undefined,
    private readonly dispatch: IpcDispatch,
  ) {}

  getUrl(): string | undefined {
    return this.url;
  }

  isRunning(): boolean {
    return Boolean(this.server?.listening);
  }

  async start(): Promise<string> {
    if (this.server?.listening && this.url) return this.url;
    if (this.startPromise) return this.startPromise;
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    // Long-lived control-plane IPC calls should not be prematurely severed by Node's
    // default request/header timeouts.
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.keepAliveTimeout = 0;
    this.server = server;
    const promise = new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Failed to resolve IPC listen address"));
          return;
        }
        resolve(`http://127.0.0.1:${address.port}`);
      });
    })
      .then((url) => {
        if (this.server !== server) {
          server.closeAllConnections?.();
          server.close();
          throw new Error("IPC server stopped while starting");
        }
        server.unref?.();
        this.url = url;
        server.removeAllListeners("error");
        server.on("error", () => {
          // Best-effort server; request-level errors are answered in handle().
        });
        return url;
      })
      .catch((error) => {
        if (this.server === server) {
          this.server = undefined;
          this.url = undefined;
        }
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Best-effort cleanup on failed start.
        }
        throw error;
      })
      .finally(() => {
        if (this.startPromise === promise) this.startPromise = undefined;
      });
    this.startPromise = promise;
    return promise;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.url = undefined;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: IpcResponse): void => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    const requestAbort = new AbortController();
    const onClientClose = (): void => {
      if (!res.writableEnded) requestAbort.abort();
    };
    res.once("close", onClientClose);
    try {
      if (req.method !== "POST") {
        reply(405, { ok: false, error: "POST required" });
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname.replace(/^\/+|\/+$/g, "");
      const action = (
        UI_NOTICE_ROUTES.has(pathname)
          ? "ui_notice"
          : POLICY_ACTION_ROUTES.has(pathname)
            ? "policy_action"
            : pathname
      ) as IpcAction;
      if (!ACTIONS.has(action)) {
        reply(404, { ok: false, error: `Unknown IPC action: ${pathname}` });
        return;
      }
      const authorization = req.headers.authorization ?? "";
      const token = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim();
      const caller = token ? this.resolveCaller(token) : undefined;
      if (!caller) {
        reply(401, { ok: false, error: "Invalid bearer token" });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 1_048_576) {
          reply(413, { ok: false, error: "IPC payload too large" });
          return;
        }
        chunks.push(chunk as Buffer);
      }
      let args: Record<string, unknown> = {};
      if (chunks.length) {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      }
      const result = await this.dispatch(caller, action, args, requestAbort.signal);
      if (!res.writableEnded && !requestAbort.signal.aborted) {
        reply(200, { ok: true, result });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof IpcForbiddenError ? 403 : 400;
      if (!res.writableEnded && !requestAbort.signal.aborted) {
        reply(status, { ok: false, error: message });
      }
    } finally {
      res.off("close", onClientClose);
    }
  }
}
