/**
 * Chat SSE smoke test against a real, running control plane.
 *
 * Usage:
 *   PORT=4171 DIRGHA_MASTER_KEY=<generated> node packages/control-plane/src/server.ts
 *   node packages/control-plane/scripts/chat-smoke.mjs
 *
 * Pure Node `fetch` + a cookie jar. Prints the HTTP status, response headers,
 * provider configuration state (NAMES ONLY, never values), and every SSE frame
 * with a relative timestamp. No dependency on the test harness.
 *
 * Optional SMOKE_STUB=1 starts a local, test-only provider on an ephemeral
 * port so token/error frames can be captured without a real credential.
 * SMOKE_STUB_FAIL=1 makes that stub return HTTP 500. The stub is never part
 * of the product path and is closed when the script exits.
 */

import { createServer } from "node:http";

const BASE_URL = (process.env.SMOKE_BASE_URL ?? "http://127.0.0.1:4171").replace(/\/+$/, "");
const MESSAGE = process.env.SMOKE_MESSAGE ?? "In one sentence, what is a hash chain?";
const USE_STUB = process.env.SMOKE_STUB === "1";
const STUB_FAIL = process.env.SMOKE_STUB_FAIL === "1";
const START = Date.now();

/** @type {Map<string, string>} */
const jar = new Map();
let csrf = "";

function stamp() {
  return `[+${String(Date.now() - START).padStart(6, " ")}ms]`;
}

function recordCookies(response) {
  for (const raw of response.headers.getSetCookie?.() ?? []) {
    const pair = raw.split(";")[0] ?? "";
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    jar.set(name, value);
    if (name === "dirgha_csrf") csrf = value;
  }
}

function cookieHeader() {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function jsonRequest(method, path, body) {
  const headers = { accept: "application/json" };
  if (cookieHeader()) headers.cookie = cookieHeader();
  if (csrf && method !== "GET") headers["x-dirgha-csrf"] = csrf;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  recordCookies(response);
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // leave as text
  }
  console.log(`${stamp()} ${method} ${path} -> HTTP ${response.status}`);
  return { status: response.status, headers: response.headers, body: parsed };
}

function providerState() {
  // Names and booleans only. Secret VALUES are never read or printed.
  const names = [
    "OPENROUTER_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_DEFAULT_MODEL",
    "OPENROUTER_FALLBACK_MODEL",
    "OPENCODE_BASE_URL",
    "OPENCODE_SERVER_USERNAME",
    "OPENCODE_SERVER_PASSWORD",
    "OLLAMA_BASE_URL",
  ];
  const state = Object.fromEntries(names.map((name) => [name, Boolean(process.env[name]?.trim())]));
  console.log(`${stamp()} provider configuration (names only, values NEVER printed):`);
  for (const [name, configured] of Object.entries(state)) {
    console.log(`${stamp()}   ${name}: ${configured ? "configured" : "not configured"}`);
  }
  return state;
}

/** Test-only local provider; it exists only in this smoke process. */
async function startStubProvider() {
  const server = createServer((req, res) => {
    if (req.url === "/api/tags") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "stub-model:latest" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      if (STUB_FAIL) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "stub provider failure" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "A real token from the " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "test-only stub provider." } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function streamChat(workspaceId, stubBaseUrl) {
  const headers = {
    accept: "text/event-stream",
    "content-type": "application/json",
    cookie: cookieHeader(),
    "x-dirgha-csrf": csrf,
  };
  console.log(`${stamp()} POST /api/v1/chat/stream (credentialed, same-origin) prompt=${JSON.stringify(MESSAGE)}`);
  console.log(`${stamp()}   cookie: ${cookieHeader().split(";").map((p) => p.split("=")[0]).join(", ")}`);
  console.log(`${stamp()}   x-dirgha-csrf present: ${Boolean(csrf)}`);
  console.log(`${stamp()}   provider override: ${stubBaseUrl ? 'ollama (test-only local stub)' : 'server default'}`);
  const body = { workspaceId, message: MESSAGE, mode: "chat" };
  if (stubBaseUrl) {
    Object.assign(body, { provider: "ollama", model: "stub-model:latest", hostTarget: stubBaseUrl });
  }
  const response = await fetch(`${BASE_URL}/api/v1/chat/stream`, {
    method: "POST",
    headers,
    credentials: "same-origin",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  console.log(`${stamp()} SSE HTTP status: ${response.status}`);
  console.log(`${stamp()} SSE response headers:`);
  for (const [name, value] of response.headers.entries()) {
    console.log(`${stamp()}   ${name}: ${value}`);
  }
  const events = [];
  if (!response.body) {
    console.log(`${stamp()} NO RESPONSE BODY`);
    return events;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstFrameAt;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (!frame.trim()) continue;
      firstFrameAt ??= Date.now();
      events.push(frame);
      console.log(`${stamp()} SSE FRAME`);
      for (const line of frame.split("\n")) console.log(`${stamp()}   ${line}`);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    events.push(buffer);
    console.log(`${stamp()} SSE FRAME (unterminated)`);
    for (const line of buffer.split("\n")) console.log(`${stamp()}   ${line}`);
  }
  const names = events.map((frame) => /^event:\s*(.*)$/m.exec(frame)?.[1] ?? "?");
  console.log(`${stamp()} SUMMARY frames=${events.length} events=${JSON.stringify(names)}`);
  console.log(`${stamp()} SUMMARY token frame seen: ${names.includes("token")}`);
  console.log(`${stamp()} SUMMARY error frame seen: ${names.includes("error")}`);
  console.log(`${stamp()} SUMMARY done frame seen: ${names.includes("done")}`);
  console.log(`${stamp()} SUMMARY first frame latency: ${firstFrameAt ? firstFrameAt - START : "never"}ms`);
  return events;
}

async function main() {
  console.log(`${stamp()} smoke target ${BASE_URL}`);
  providerState();
  const email = `chat-smoke-${Date.now()}@example.test`;
  const registered = await jsonRequest("POST", "/api/v1/auth/register", {
    email,
    password: "correct-horse-battery-staple",
    name: "Chat Smoke",
  });
  if (registered.status !== 201) throw new Error(`register failed: ${JSON.stringify(registered.body)}`);
  console.log(`${stamp()} cookies: ${[...jar.keys()].join(", ")}`);
  const created = await jsonRequest("POST", "/api/v1/workspaces", { name: "Smoke Workspace" });
  if (created.status !== 201) throw new Error(`workspace create failed: ${JSON.stringify(created.body)}`);
  const workspaceId = created.body?.workspace?.id;
  if (!workspaceId) throw new Error(`workspace id missing: ${JSON.stringify(created.body)}`);
  const quota = await jsonRequest("GET", `/api/v1/chat/quota?workspaceId=${encodeURIComponent(workspaceId)}`);
  console.log(`${stamp()} quota: ${JSON.stringify(quota.body)}`);
  const stub = USE_STUB ? await startStubProvider() : undefined;
  try {
    await streamChat(workspaceId, stub?.baseUrl);
  } finally {
    await stub?.close();
  }
}

main().catch((error) => {
  console.error(`${stamp()} SMOKE FAILED: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
