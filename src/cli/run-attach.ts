/**
 * `dirgha run --attach <url>` — submit a prompt to a running control-plane
 * service (`dirgha server`) instead of running the agent locally.
 *
 * The client creates a session, subscribes to its SSE event stream, submits
 * the prompt, and streams text deltas until `agent_end`. Authentication uses
 * the bearer token (from `--token` or the local service descriptor) or HTTP
 * Basic credentials passed with `--username`/`--password`.
 */

import { stdout, stderr } from "node:process";
import type { EventNotification } from "../daemon/protocol.js";
import { parseSseStream, readServiceDescriptor } from "./subcommands/server.js";

export interface AttachTarget {
  url: string;
  token?: string;
  username?: string;
  password?: string;
}

export interface ResolveAttachResult {
  target?: AttachTarget;
  error?: string;
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

/**
 * Work out which control-plane URL to talk to: `--attach <url|host[:port]>`
 * wins, then `--port` builds `http://127.0.0.1:<port>`. Credentials come from
 * the flags or from the local descriptor when it describes the same URL.
 */
export function resolveAttachTarget(flags: Record<string, string | boolean>): ResolveAttachResult {
  const attachFlag = typeof flags.attach === "string" ? flags.attach : undefined;
  const portFlag = flags.port !== undefined ? flags.port : undefined;
  if (attachFlag === undefined && portFlag === undefined) {
    return { error: "no attach target" };
  }
  let port: number | undefined;
  if (portFlag !== undefined) {
    if (typeof portFlag !== "string" || !/^\d+$/.test(portFlag)) {
      return { error: "--port must be an integer between 1 and 65535" };
    }
    port = Number.parseInt(portFlag, 10);
    if (port < 1 || port > 65535) {
      return { error: "--port must be an integer between 1 and 65535" };
    }
  }
  let url: string;
  if (attachFlag !== undefined) {
    url = normalizeUrl(attachFlag);
    if (port !== undefined && !/:\d+$/.test(url.replace(/^https?:\/\//i, ""))) {
      url = `${url}:${port}`;
    }
  } else {
    url = `http://127.0.0.1:${port}`;
  }
  const descriptor = readServiceDescriptor();
  const token =
    typeof flags.token === "string"
      ? flags.token
      : descriptor?.url === url
        ? descriptor.token
        : undefined;
  const username =
    typeof flags.username === "string"
      ? flags.username
      : typeof flags.u === "string"
        ? flags.u
        : undefined;
  const password =
    typeof flags.password === "string"
      ? flags.password
      : typeof flags.p === "string"
        ? flags.p
        : undefined;
  if ((username === undefined) !== (password === undefined)) {
    return { error: "--username and --password must be given together" };
  }
  return {
    target: {
      url,
      ...(token !== undefined ? { token } : {}),
      ...(username !== undefined && password !== undefined
        ? { username, password }
        : {}),
    },
  };
}

export interface RunAttachedOptions {
  target: AttachTarget;
  prompt: string;
  model?: string;
  system?: string;
  format: "text" | "json" | "stream-json";
  signal?: AbortSignal;
}

export interface RunAttachedResult {
  code: number;
  sessionId?: string;
  text: string;
  error?: string;
}

function authHeader(target: AttachTarget): string | undefined {
  if (target.token) return `Bearer ${target.token}`;
  if (target.username !== undefined && target.password !== undefined) {
    return `Basic ${Buffer.from(`${target.username}:${target.password}`).toString("base64")}`;
  }
  return undefined;
}

async function errorDetail(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(body) as { error?: string };
    if (typeof parsed.error === "string") return `${res.status} ${parsed.error}`;
  } catch {
    /* not JSON */
  }
  return `${res.status} ${body}`.trim();
}

export async function runAttached(opts: RunAttachedOptions): Promise<RunAttachedResult> {
  const { target } = opts;
  const auth = authHeader(target);
  if (!auth) {
    return {
      code: 2,
      text: "",
      error:
        "run --attach needs credentials: pass --token, or --username and --password, or run `dirgha server` on this machine to write the service descriptor",
    };
  }
  const baseHeaders: Record<string, string> = {
    authorization: auth,
    "content-type": "application/json",
  };
  const signal = opts.signal;

  const created = await fetch(`${target.url}/sessions`, {
    method: "POST",
    headers: baseHeaders,
    body: JSON.stringify({
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.system !== undefined ? { system: opts.system } : {}),
    }),
    ...(signal ? { signal } : {}),
  }).catch((err: unknown) => {
    throw new Error(`cannot reach ${target.url}: ${err instanceof Error ? err.message : String(err)}`);
  });
  if (!created.ok) {
    return { code: 3, text: "", error: await errorDetail(created) };
  }
  const session = (await created.json()) as { sessionId?: string };
  const sessionId = session.sessionId;
  if (!sessionId) {
    return { code: 3, text: "", error: "control plane returned no session id" };
  }

  const events = await fetch(`${target.url}/sessions/${encodeURIComponent(sessionId)}/events`, {
    headers: { authorization: auth, accept: "text/event-stream" },
    ...(signal ? { signal } : {}),
  });
  if (!events.ok || !events.body) {
    return { code: 3, sessionId, text: "", error: await errorDetail(events) };
  }

  const submitted = await fetch(
    `${target.url}/sessions/${encodeURIComponent(sessionId)}/prompt`,
    {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ prompt: opts.prompt }),
      ...(signal ? { signal } : {}),
    },
  );
  if (!submitted.ok) {
    return { code: 3, sessionId, text: "", error: await errorDetail(submitted) };
  }

  let text = "";
  for await (const notification of parseSseStream(events.body)) {
    const event = notification.event;
    if (event.type === "text_delta") {
      text += event.delta;
      if (opts.format === "text") stdout.write(event.delta);
    } else if (event.type === "error") {
      return { code: 3, sessionId, text, error: event.message };
    } else if (event.type === "agent_end") {
      break;
    }
  }
  if (opts.format === "text") {
    if (text.length > 0 && !text.endsWith("\n")) stdout.write("\n");
  } else {
    stdout.write(`${JSON.stringify({ ok: true, data: { sessionId, text } })}\n`);
  }
  return { code: 0, sessionId, text };
}

export function reportAttachFailure(result: RunAttachedResult, asJson: boolean): number {
  const message = result.error ?? "attach run failed";
  if (asJson) {
    stderr.write(
      `${JSON.stringify({ ok: false, error: { code: "ATTACH_FAILED", message } })}\n`,
    );
  } else {
    stderr.write(`dirgha run: ${message}\n`);
  }
  return result.code;
}
