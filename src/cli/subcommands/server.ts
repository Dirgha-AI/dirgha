/**
 * `dirgha server` and `dirgha attach` — phase-1 server control plane.
 *
 *   dirgha server [--host 127.0.0.1] [--port <n>] [--token <t>] [--json]
 *   dirgha attach <session-id> [--url <url>] [--token <t>] [--json] [--timeout-ms <n>]
 *
 * `serve` starts the loopback-only HTTP/SSE control plane over the existing
 * DaemonServer JSON-RPC seam and registers a per-user service descriptor
 * (`~/.dirgha/serve.json`, mode 0600) so there is exactly one shared service:
 * a second `serve` reuses the live one instead of starting a second writer,
 * and `attach` streams an existing session's events from it.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stderr, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { emitJson, fail, ok } from "../json.js";
import { loadConfig } from "../config.js";
import { createSessionStore } from "../../context/session.js";
import { ProviderRegistry } from "../../providers/index.js";
import { createToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import { DaemonServer, startControlPlaneServer } from "../../daemon/server.js";
import type {
  ControlPlaneServiceInfo,
  EventNotification,
} from "../../daemon/protocol.js";

const HELP_SERVE = `Usage: dirgha server [--host 127.0.0.1] [--port <n>] [--token <t>] [-u <user> -p <password>] [--json]

Serve the session control plane over loopback HTTP/SSE. One shared service per
user: a second \`dirgha server\` prints the running URL and exits instead of
starting another writer.

  GET  /health                        service health
  GET  /sessions                      list sessions
  POST /sessions                      start a session ({ model?, system? })
  GET  /sessions/:id                  session messages
  POST /sessions/:id/prompt           submit a prompt ({ prompt })
  POST /sessions/:id/resume           resume a stored session
  GET  /sessions/:id/events           SSE stream of session events

Auth: Authorization: Bearer <token> on every route. The token is generated on
start and stored in ~/.dirgha/serve.json (mode 0600) unless --token is given.
Pass -u/--username and -p/--password together to also accept HTTP Basic auth.
Loopback only: a non-loopback --host is refused.
`;

const HELP_ATTACH = `Usage: dirgha attach <session-id> [--url <url>] [--token <t>] [-u <user> -p <password>] [--json] [--timeout-ms <n>]

Follow a running session's events from the shared \`dirgha server\` control plane
and print them until the turn ends (agent_end) or Ctrl-C. Without --url the
service descriptor at ~/.dirgha/serve.json is used.
`;

/** Descriptor path for the shared control-plane service. */
export function serveDescriptorPath(): string {
  return process.env.DIRGHA_SERVE_DESCRIPTOR ?? join(homedir(), ".dirgha", "serve.json");
}

/** Read the service descriptor, or undefined when absent/invalid. */
export function readServiceDescriptor(
  path: string = serveDescriptorPath(),
): ControlPlaneServiceInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ControlPlaneServiceInfo>;
    if (
      parsed.schema === "dirgha.control-plane.service.v1" &&
      typeof parsed.url === "string" &&
      typeof parsed.token === "string"
    ) {
      return parsed as ControlPlaneServiceInfo;
    }
  } catch {
    // missing or unreadable descriptor
  }
  return undefined;
}

/** True when the described service answers an authenticated health probe. */
export async function probeService(
  info: Pick<ControlPlaneServiceInfo, "url" | "token">,
  timeoutMs = 1500,
): Promise<boolean> {
  try {
    const res = await fetch(`${info.url}/health`, {
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function acquireLock(path: string): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, "wx", 0o600);
    closeSync(fd);
    chmodSync(path, 0o600);
    return true;
  } catch {
    return false;
  }
}

export async function createServeDaemon(cwd: string): Promise<DaemonServer> {
  return new DaemonServer({
    registry: createToolRegistry(builtInTools),
    providers: new ProviderRegistry(),
    sessions: createSessionStore({ directory: join(homedir(), ".dirgha", "sessions") }),
    config: await loadConfig(cwd),
    cwd,
  });
}

export const serverSubcommand: Subcommand = {
  name: "server",
  description: "Serve the session control plane over loopback HTTP/SSE (one shared service)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write(HELP_SERVE);
      return 0;
    }
    const descriptorPath = serveDescriptorPath();
    const existing = readServiceDescriptor(descriptorPath);
    if (existing && (await probeService(existing))) {
      if (flags.json === true) {
        emitJson(ok({ url: existing.url, pid: existing.pid, reused: true }));
      } else {
        stdout.write(`dirgha server: already running at ${existing.url} (pid ${existing.pid})\n`);
      }
      return 0;
    }
    if (existing) {
      try {
        unlinkSync(descriptorPath);
      } catch {
        // stale descriptor already removed
      }
    }
    const lockPath = `${descriptorPath}.lock`;
    if (!acquireLock(lockPath)) {
      const raced = readServiceDescriptor(descriptorPath);
      if (raced && (await probeService(raced))) {
        stdout.write(`dirgha server: already running at ${raced.url} (pid ${raced.pid})\n`);
        return 0;
      }
      stderr.write("dirgha server: another server is starting (lock held)\n");
      return 1;
    }
    const username = typeof flags.username === "string" ? flags.username : typeof flags.u === "string" ? flags.u : undefined;
    const password = typeof flags.password === "string" ? flags.password : typeof flags.p === "string" ? flags.p : undefined;
    if ((username === undefined) !== (password === undefined)) {
      stderr.write("dirgha server: --username and --password must be given together\n");
      return 2;
    }
    if (username === "" || password === "") {
      stderr.write("dirgha server: --username and --password must not be empty\n");
      return 2;
    }
    let control: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined;
    try {
      const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
      const rawPort = flags.port;
      const port = typeof rawPort === "string" ? Number.parseInt(rawPort, 10) : 0;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        stderr.write("dirgha server: --port must be an integer between 0 and 65535\n");
        return 2;
      }
      const daemon = await createServeDaemon(ctx.cwd);
      control = await startControlPlaneServer({
        dispatch: (req) => daemon.dispatch(req),
        subscribe: (listener) =>
          daemon.onNotification((method, params) => {
            if (method === "event.stream") listener(params as EventNotification);
          }),
        host,
        port,
        ...(typeof flags.token === "string" ? { token: flags.token } : {}),
        ...(username !== undefined && password !== undefined
          ? { basicAuth: { username, password } }
          : {}),
        cwd: ctx.cwd,
        descriptorPath,
      });
      if (flags.json === true) {
        emitJson(ok({ url: control.url, host: control.host, port: control.port, pid: process.pid }));
      } else {
        stdout.write(`dirgha server listening on ${control.url}\n`);
        stdout.write(`service descriptor: ${descriptorPath}\n`);
      }
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      await control.close();
      control = undefined;
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (flags.json === true) emitJson(fail("INTERNAL", message));
      else stderr.write(`dirgha server: ${message}\n`);
      return 1;
    } finally {
      if (control) await control.close().catch(() => undefined);
      try {
        unlinkSync(lockPath);
      } catch {
        // lock already removed
      }
    }
  },
};

/** Parse SSE `data:` frames into notifications. Exported for tests. */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<EventNotification> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (!data) continue;
        try {
          yield JSON.parse(data) as EventNotification;
        } catch {
          // ignore malformed frames
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export const attachSubcommand: Subcommand = {
  name: "attach",
  description: "Follow a running session's events from the shared serve control plane",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    void ctx;
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write(HELP_ATTACH);
      return 0;
    }
    const sessionId = positionals[0];
    if (!sessionId) {
      stderr.write("dirgha attach: missing <session-id>\n");
      return 2;
    }
    const descriptor = readServiceDescriptor();
    const url = typeof flags.url === "string" ? flags.url : descriptor?.url;
    const token = typeof flags.token === "string" ? flags.token : descriptor?.token;
    const username = typeof flags.username === "string" ? flags.username : typeof flags.u === "string" ? flags.u : undefined;
    const password = typeof flags.password === "string" ? flags.password : typeof flags.p === "string" ? flags.p : undefined;
    if ((username === undefined) !== (password === undefined)) {
      stderr.write("dirgha attach: --username and --password must be given together\n");
      return 2;
    }
    const basic = username !== undefined && password !== undefined
      ? `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
      : undefined;
    if (!url || (!token && !basic)) {
      stderr.write(
        "dirgha attach: no running dirgha server found — start one with `dirgha server` or pass --url and --token (or --username/--password)\n",
      );
      return 1;
    }
    const asJson = flags.json === true;
    const timeoutMs = typeof flags["timeout-ms"] === "string" ? Number(flags["timeout-ms"]) : undefined;
    const abort = new AbortController();
    const timer =
      timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? setTimeout(() => abort.abort(), timeoutMs)
        : undefined;
    const onSigint = () => abort.abort();
    process.once("SIGINT", onSigint);
    try {
      const res = await fetch(`${url}/sessions/${encodeURIComponent(sessionId)}/events`, {
        headers: {
          authorization: basic ?? `Bearer ${token ?? ""}`,
          accept: "text/event-stream",
        },
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => "");
        stderr.write(`dirgha attach: ${res.status} ${detail}\n`);
        return 1;
      }
      for await (const notification of parseSseStream(res.body)) {
        if (asJson) {
          stdout.write(`${JSON.stringify(notification)}\n`);
        } else {
          printEvent(notification);
        }
        if (notification.event.type === "agent_end") return 0;
        if (notification.event.type === "error") {
          if (!asJson) stderr.write(`\ndirgha attach: ${notification.event.message}\n`);
          return 1;
        }
      }
      return 0;
    } catch (err) {
      if (abort.signal.aborted) return 0;
      stderr.write(`dirgha attach: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      if (timer) clearTimeout(timer);
      process.off("SIGINT", onSigint);
    }
  },
};

function printEvent(notification: EventNotification): void {
  const event = notification.event;
  switch (event.type) {
    case "text_delta":
      stdout.write(event.delta);
      break;
    case "text_end":
      stdout.write("\n");
      break;
    case "tool_exec_start":
      stdout.write(`\n[tool] ${event.name}\n`);
      break;
    case "tool_exec_end":
      stdout.write(`[tool ${event.isError ? "error" : "ok"}] ${event.durationMs}ms\n`);
      break;
    case "turn_end":
      stdout.write("\n");
      break;
    default:
      break;
  }
}
