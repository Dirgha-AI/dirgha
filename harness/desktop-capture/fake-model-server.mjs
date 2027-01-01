import { createServer } from "node:http";

export const FAKE_MODELS = ["fake-fast", "fake-reasoner"];

export function fakeReply(model, prompt) {
  const text = String(prompt ?? "");
  const attached = /Attached workspace context:\s*\n- ([^\n]+)/.exec(text);
  if (attached) return `FAKEMODEL[${model}] saw attached file ${attached[1].trim()}`;
  return `FAKEMODEL[${model}] echo: ${text.split("\n")[0].slice(0, 80)}`;
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };

export function startFakeModelServer({ host = "127.0.0.1", port = 0 } = {}) {
  const calls = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const json = (status, value) => { response.writeHead(status, { ...CORS, "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
      if (request.method === "OPTIONS") { response.writeHead(204, CORS); response.end(); return; }
      if (request.method === "GET" && request.url?.endsWith("/models")) {
        calls.push({ method: "GET", url: request.url });
        json(200, { object: "list", data: FAKE_MODELS.map((id) => ({ id, object: "model", created: 0, owned_by: "local-fake" })) });
        return;
      }
      if (request.method === "POST" && request.url?.endsWith("/chat/completions")) {
        let parsed = {};
        try { parsed = JSON.parse(body || "{}"); } catch { parsed = {}; }
        const last = [...(Array.isArray(parsed.messages) ? parsed.messages : [])].reverse().find((message) => message?.role === "user");
        const prompt = typeof last?.content === "string" ? last.content : "";
        const model = typeof parsed.model === "string" ? parsed.model : "unknown";
        const reply = fakeReply(model, prompt);
        calls.push({ method: "POST", url: request.url, model, prompt, reply });
        json(200, { id: "chatcmpl-capture", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } });
        return;
      }
      json(404, { error: "not found" });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ server, port: address.port, baseUrl: `http://${host}:${address.port}/v1`, calls, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}
