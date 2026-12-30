/**
 * Regression for SANC-640 D1 through the resume caller: resuming a session
 * must append only the new turn's messages, never a second copy of what the
 * kernel loop already wrote.
 */

import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { createSessionStore } from "../../context/session.js";
import { resumeSubcommand } from "../subcommands/resume.js";

function startMock(): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "resumed answer" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ port, close: () => server.close() });
    });
  });
}

describe("resume persists only the new turn", () => {
  const saved = {
    key: process.env.DEEPSEEK_API_KEY,
    url: process.env.DEEPSEEK_BASE_URL,
  };
  afterEach(() => {
    if (saved.key === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = saved.key;
    if (saved.url === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = saved.url;
  });

  it("does not duplicate assistant messages after resume", async () => {
    const mock = await startMock();
    process.env.DEEPSEEK_API_KEY = "mock-key";
    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${mock.port}/v1`;
    try {
      const store = createSessionStore();
      const session = await store.create(`resume-${Date.now()}`);
      await session.append({
        type: "message",
        ts: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: "first question" },
      });
      await session.append({
        type: "message",
        ts: "2026-01-01T00:00:01.000Z",
        message: { role: "assistant", content: "first answer" },
      });
      const code = await resumeSubcommand.run([
        session.id,
        "follow up",
        "--json",
        "--max-turns",
        "2",
        "-m",
        "deepseek/mock",
      ]);
      expect(code).toBe(0);
      const messages = await session.messages();
      expect(messages).toHaveLength(4); // prior 2 + user turn + assistant reply
      const texts = JSON.stringify(messages);
      expect(texts.match(/resumed answer/g)).toHaveLength(1);
    } finally {
      mock.close();
    }
  });
});
