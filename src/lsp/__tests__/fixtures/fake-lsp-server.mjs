#!/usr/bin/env node
/**
 * Minimal in-repo LSP fixture speaking Content-Length framed JSON-RPC over
 * stdio. Used by tests only; not shipped in the package.
 *
 * Env:
 *   FAKE_LSP_MODE = normal | hang-init | hang-request | crash-on-request
 *   FAKE_LSP_LABEL = optional label appended to diagnostic source
 */

import fs from "node:fs";

const mode = process.env.FAKE_LSP_MODE || "normal";
const label = process.env.FAKE_LSP_LABEL || "fake-lsp";

let buffer = Buffer.alloc(0);
const docs = new Map();

function send(msg) {
  const body = JSON.stringify(msg);
  const frame = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
  try {
    process.stdout.write(frame);
  } catch {
    /* parent gone */
  }
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function computeDiagnostics(text, languageId) {
  const out = [];
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes("BUG")) {
      out.push({
        range: {
          start: { line: i, character: 0 },
          end: { line: i, character: Math.max(1, line.length) },
        },
        severity: 1,
        source: label,
        message: `BUG marker (${languageId})`,
      });
    }
    if (line.includes("WARN")) {
      out.push({
        range: {
          start: { line: i, character: 0 },
          end: { line: i, character: Math.max(1, line.length) },
        },
        severity: 2,
        source: label,
        message: `WARN marker (${languageId})`,
      });
    }
  }
  return out;
}

function publish(uri, languageId, text) {
  notify("textDocument/publishDiagnostics", {
    uri,
    diagnostics: computeDiagnostics(text, languageId),
  });
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  const isRequest = Object.prototype.hasOwnProperty.call(msg, "id");

  if (msg.method === "initialize") {
    if (mode === "hang-init") return;
    reply(msg.id, {
      capabilities: {
        textDocumentSync: { openClose: true, change: 1 },
        definitionProvider: true,
        referencesProvider: true,
        hoverProvider: true,
        documentSymbolProvider: true,
        codeActionProvider: true,
        publishDiagnostics: {},
      },
      serverInfo: { name: label, version: "1.0.0" },
    });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "workspace/didChangeConfiguration") return;
  if (msg.method === "textDocument/didOpen") {
    const td = msg.params?.textDocument;
    if (!td) return;
    docs.set(td.uri, {
      languageId: td.languageId || "plaintext",
      text: td.text || "",
      version: td.version || 1,
    });
    publish(td.uri, td.languageId || "plaintext", td.text || "");
    return;
  }
  if (msg.method === "textDocument/didChange") {
    const td = msg.params?.textDocument;
    const changes = msg.params?.contentChanges || [];
    const existing = docs.get(td?.uri) || {
      languageId: "plaintext",
      text: "",
      version: 1,
    };
    const text = changes.length ? changes[changes.length - 1].text : existing.text;
    existing.text = text;
    existing.version = td?.version || existing.version + 1;
    docs.set(td?.uri, existing);
    publish(td.uri, existing.languageId, text);
    return;
  }
  if (msg.method === "textDocument/definition") {
    if (mode === "hang-request") return;
    if (mode === "crash-on-request") process.exit(1);
    if (mode === "crash-once") {
      const marker = process.env.FAKE_LSP_MARKER;
      if (marker && !fs.existsSync(marker)) {
        try {
          fs.writeFileSync(marker, "crashed");
        } catch {
          /* ignore */
        }
        process.exit(1);
      }
    }
    const uri = msg.params?.textDocument?.uri || "";
    reply(msg.id, [
      {
        uri,
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 1 },
        },
      },
    ]);
    return;
  }
  if (msg.method === "textDocument/references") {
    if (mode === "hang-request") return;
    if (mode === "crash-on-request") process.exit(1);
    const uri = msg.params?.textDocument?.uri || "";
    reply(msg.id, [
      {
        uri,
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 1 },
        },
      },
      {
        uri,
        range: {
          start: { line: 1, character: 0 },
          end: { line: 1, character: 1 },
        },
      },
    ]);
    return;
  }
  if (msg.method === "textDocument/hover") {
    if (mode === "hang-request") return;
    if (mode === "crash-on-request") process.exit(1);
    reply(msg.id, {
      contents: { kind: "markdown", value: `Hover from ${label}` },
    });
    return;
  }
  if (msg.method === "textDocument/documentSymbol") {
    if (mode === "hang-request") return;
    if (mode === "crash-on-request") process.exit(1);
    const uri = msg.params?.textDocument?.uri || "";
    reply(msg.id, [
      {
        name: "fixtureSymbol",
        kind: 12,
        location: {
          uri,
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 },
          },
        },
      },
    ]);
    return;
  }
  if (msg.method === "textDocument/codeAction") {
    if (mode === "hang-request") return;
    if (mode === "crash-on-request") process.exit(1);
    reply(msg.id, [
      {
        title: "Fix BUG marker",
        kind: "quickfix",
        isPreferred: true,
        edit: { changes: {} },
      },
    ]);
    return;
  }
  if (msg.method === "shutdown") {
    reply(msg.id, null);
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
  }
  if (isRequest) {
    replyError(msg.id, -32601, `method not found: ${msg.method}`);
  }
}

function pump() {
  while (true) {
    const headerEndCrlf = buffer.indexOf("\r\n\r\n");
    const headerEndLf = buffer.indexOf("\n\n");
    let headerEnd = headerEndCrlf;
    let sepLen = 4;
    if (headerEnd === -1 || (headerEndLf !== -1 && headerEndLf < headerEnd)) {
      if (headerEndLf === -1) break;
      headerEnd = headerEndLf;
      sepLen = 2;
    }
    if (headerEnd === -1) break;
    const header = buffer.subarray(0, headerEnd).toString("ascii");
    const match = header.match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      buffer = buffer.subarray(headerEnd + sepLen);
      continue;
    }
    const len = parseInt(match[1], 10);
    const start = headerEnd + sepLen;
    if (buffer.length < start + len) break;
    const body = buffer.subarray(start, start + len).toString("utf8");
    buffer = buffer.subarray(start + len);
    try {
      handle(JSON.parse(body));
    } catch {
      /* ignore malformed */
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
  pump();
});
process.stdin.on("end", () => {
  process.exit(0);
});
