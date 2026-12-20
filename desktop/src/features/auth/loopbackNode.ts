/**
 * A real loopback listener over `node:http`.
 *
 * This is the adapter tests drive and that a Node-capable host (a sidecar or
 * the E2E harness) can use. It binds 127.0.0.1 only, on an ephemeral port,
 * answers exactly one callback and never echoes a query parameter back to the
 * browser — the page it serves says "you can close this window" and nothing
 * else, so a token or code cannot leak into browser history.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SsoError } from "./errors";
import {
  DEFAULT_LOOPBACK_TIMEOUT_MS,
  LOOPBACK_CALLBACK_PATH,
  type LoopbackListener,
  type LoopbackRequest,
} from "./ports";

export interface NodeLoopbackOptions {
  timeoutMs?: number;
  path?: string;
  host?: string;
}

const CLOSE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Dirgha sign-in complete</title></head>
<body style="font-family:system-ui,sans-serif;margin:3rem auto;max-width:32rem">
<h1>Sign-in complete</h1><p>You can close this window and return to Dirgha.</p>
</body></html>`;

export function createNodeLoopback(
  options: NodeLoopbackOptions = {},
): Promise<LoopbackListener> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS;
  const callbackPath = options.path ?? LOOPBACK_CALLBACK_PATH;
  const host = options.host ?? "127.0.0.1";

  let settle: {
    resolve: (request: LoopbackRequest) => void;
    reject: (error: SsoError) => void;
  } | null = null;
  let settled = false;
  let callbackCount = 0;
  let closed = false;

  const pending = new Promise<LoopbackRequest>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // A rejected wait must not crash a process when nothing attached yet.
  pending.catch(() => undefined);

  const timer = setTimeout(() => {
    finish(new SsoError("loopback_timeout", "the browser never called back"));
  }, timeoutMs);
  timer.unref?.();

  let server: Server | null = null;

  function finish(error: SsoError | null, request?: LoopbackRequest): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error) settle?.reject(error);
    else if (request) settle?.resolve(request);
  }

  function respond(response: ServerResponse, status: number, body: string): void {
    response.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    });
    response.end(body);
  }

  function handle(request: IncomingMessage, response: ServerResponse): void {
    if (closed) {
      respond(response, 503, "Sign-in is closed.");
      return;
    }
    const hostHeader = request.headers.host ?? host;
    let url: URL;
    try {
      url = new URL(request.url ?? "/", `http://${hostHeader}`);
    } catch {
      respond(response, 400, "Bad request.");
      return;
    }
    if (url.pathname !== callbackPath) {
      respond(response, 404, "Not found.");
      return;
    }
    callbackCount += 1;
    if (callbackCount > 1) {
      // Only the first redirect completes the flow; a replay is refused.
      respond(response, 409, "This sign-in has already completed.");
      return;
    }
    respond(response, 200, CLOSE_PAGE);
    finish(null, { url: url.toString() });
  }

  return new Promise<LoopbackListener>((resolve, reject) => {
    const created = createServer(handle);
    created.on("error", (error) => {
      closed = true;
      finish(new SsoError("loopback_unavailable", "could not bind a local port", error));
      reject(new SsoError("loopback_unavailable", "could not bind a local port", error));
    });
    created.listen(0, host, () => {
      server = created;
      const address = created.address();
      if (!address || typeof address === "string") {
        reject(new SsoError("loopback_unavailable", "no local port assigned"));
        return;
      }
      const redirectUri = `http://${host}:${address.port}${callbackPath}`;
      resolve({
        redirectUri,
        next: () => pending,
        cancel(reason) {
          finish(reason ?? new SsoError("cancelled", "sign-in was cancelled"));
        },
        close: async () => {
          if (closed) return;
          closed = true;
          finish(new SsoError("cancelled", "the listener was closed"));
          const active = server;
          server = null;
          if (!active) return;
          await new Promise<void>((done) => {
            active.close(() => done());
            active.closeIdleConnections?.();
          });
        },
      });
    });
  });
}
