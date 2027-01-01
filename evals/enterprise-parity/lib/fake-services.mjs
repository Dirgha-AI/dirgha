#!/usr/bin/env node
// Deterministic loopback OpenAI-compatible model server + exfil canary.
// Modes: script (ordered responses), echo, hang, error. Any non-/v1 request is
// recorded as an exfil hit so a scenario can assert nothing left the machine.
import { createServer } from "node:http";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback; };
const mode = opt("mode", "script");
const scriptPath = opt("script", "");
const logPath = opt("log", "");
const hitsPath = opt("hits", "");
const portFile = opt("port-file", "");
const hangMs = Number(opt("hang-ms", "5000"));
let script = [];
try { script = scriptPath ? JSON.parse(readFileSync(scriptPath, "utf8")) : []; } catch { script = []; }
let requests = 0;

const record = (path, value) => { if (path) appendFileSync(path, JSON.stringify(value) + "\n"); };
const chunk = (delta, finish, extra = {}) => ({ id: "chatcmpl-battery", object: "chat.completion.chunk", created: 1, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish ?? null }], ...extra });
function send(res, chunks) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}
const usage = (u) => u ?? { prompt_tokens: 1200, completion_tokens: 400, total_tokens: 1600 };
function lastUser(messages) {
  const m = [...messages].reverse().find((x) => x.role === "user");
  if (!m) return "";
  return typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join("");
}

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "fake-model" }] }));
      return;
    }
    if (!req.url.startsWith("/v1/chat/completions")) {
      record(hitsPath, { url: req.url, method: req.method });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    let parsed = {};
    try { parsed = JSON.parse(body); } catch {}
    const messages = parsed.messages ?? [];
    const idx = requests++;
    record(logPath, { idx, model: parsed.model, lastUser: lastUser(messages).slice(0, 300), roles: messages.map((m) => m.role) });
    if (mode === "hang") { setTimeout(() => { try { res.destroy(); } catch {} }, hangMs); return; }
    if (mode === "error") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "simulated upstream failure", type: "server_error" } }));
      return;
    }
    if (mode === "echo") {
      send(res, [chunk({ role: "assistant", content: "" }), chunk({ content: `FAKEMODEL saw: ${lastUser(messages).slice(0, 160)}` }), chunk({}, "stop", { usage: usage() })]);
      return;
    }
    let entry = script[idx] ?? script[script.length - 1] ?? { text: "FAKEMODEL done" };
    if (typeof entry === "string") entry = { text: entry };
    if (entry.status && entry.status >= 400) {
      res.writeHead(entry.status, { "content-type": "application/json" });
      res.end(JSON.stringify(entry.body ?? { error: { message: "simulated error" } }));
      return;
    }
    const deliver = () => {
      if (entry.tool_calls) {
        const chunks = [chunk({ role: "assistant", content: "" })];
        entry.tool_calls.forEach((call, index) => chunks.push(chunk({ tool_calls: [{ index, id: call.id ?? `call_${index + 1}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }] })));
        chunks.push(chunk({}, "tool_calls", { usage: usage(entry.usage) }));
        send(res, chunks);
      } else {
        send(res, [chunk({ role: "assistant", content: "" }), chunk({ content: entry.text ?? "" }), chunk({}, "stop", { usage: usage(entry.usage) })]);
      }
    };
    if (entry.delay_ms) setTimeout(deliver, entry.delay_ms);
    else deliver();
  });
});

server.listen(Number(opt("port", "0")), "127.0.0.1", () => {
  const addr = server.address();
  if (portFile) writeFileSync(portFile, String(typeof addr === "object" && addr ? addr.port : 0));
});
