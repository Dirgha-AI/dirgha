// Licensed under the Apache License, Version 2.0.
// Deterministic loopback OpenAI-compatible model server: no provider keys,
// no network beyond loopback, identical replies for identical prompts.
import { createServer } from "node:http";
export function fakeReply(messages = []) {
  let last = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    const content = message.content;
    last = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("") : "";
    break;
  }
  const flat = String(last).replace(/\s+/g, " ").trim();
  return flat ? `FAKEMODEL ok: ${flat.slice(0, 80)}` : "FAKEMODEL ok";
}
export async function startFakeModel({ host = "127.0.0.1", port = 0 } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = (req.url ?? "").split("?")[0];
      if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
        const body = JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.method !== "POST" || !/^\/(v1\/)?chat\/completions$/.test(url)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      let payload = {};
      try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { payload = {}; }
      requests.push({ url, model: payload.model ?? null, stream: payload.stream === true, messages: (payload.messages ?? []).length });
      const reply = fakeReply(payload.messages ?? []), id = `fake-${requests.length}`, model = payload.model ?? "fake-model";
      if (payload.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.write(chunk({ role: "assistant", content: reply }));
        res.write(chunk({}, "stop"));
        res.end("data: [DONE]\n\n");
        return;
      }
      const body = JSON.stringify({ id, object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return { url: `http://${host}:${actualPort}/v1`, port: actualPort, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
