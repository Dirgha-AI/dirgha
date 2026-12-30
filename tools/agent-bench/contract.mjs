// Session + receipt helpers shared by bench.mjs, hardening.mjs and fleet.mjs.
// Deterministic, no model calls.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const sha256 = (data) =>
  createHash("sha256").update(data).digest("hex");

export function canonicalJSON(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(",")}}`;
}

export function fileSha(file) {
  if (!file || !fs.existsSync(file)) return null;
  return sha256(fs.readFileSync(file));
}

export function binaryInfo(bin) {
  if (!bin) return { path: null, sha256: null };
  if (bin.includes(" ")) {
    const target = bin.split(/\s+/).find((part) => part.includes("/"));
    return { path: bin, sha256: target ? fileSha(target) : null };
  }
  return { path: bin, sha256: fileSha(bin) };
}

/** Cost for a run from a per-million pricing table; unknown models return null. */
export function runCost(usage, pricing) {
  if (!pricing) return null;
  const inRate = Number(pricing.inputPerMillion ?? 0);
  const outRate = Number(pricing.outputPerMillion ?? 0);
  const cachedRate = Number(pricing.cachedPerMillion ?? inRate);
  const cost =
    ((usage.inputTokens ?? 0) * inRate +
      (usage.outputTokens ?? 0) * outRate +
      (usage.cachedTokens ?? 0) * cachedRate) /
    1_000_000;
  return Number(cost.toFixed(6));
}

/** Find the session JSONL for a session id under an isolated HOME. */
export function sessionPathFor(homeDir, sessionId) {
  if (!sessionId) return null;
  const p = path.join(homeDir, ".dirgha", "sessions", `${sessionId}.jsonl`);
  return fs.existsSync(p) ? p : null;
}

function messageSignature(message) {
  const role = message?.role ?? "?";
  const content = message?.content;
  const parts = Array.isArray(content)
    ? content.map((p) =>
        p?.type === "tool_use"
          ? `tool_use:${p.id}:${p.name}`
          : p?.type === "tool_result"
            ? `tool_result:${p.toolUseId}`
            : `${p?.type}:${(p?.text ?? "").slice(0, 48)}`,
      )
    : [String(content ?? "").slice(0, 64)];
  return `${role}|${parts.join("+")}`;
}

/**
 * Inspect one session JSONL for the long-horizon invariants:
 *  - no duplicated assistant/tool messages (the SANC-640 D1 class)
 *  - tool results follow the assistant tool_use that requested them (D2)
 */
export function inspectSession(file) {
  if (!file || !fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8");
  const entries = [];
  let parseErrors = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      parseErrors += 1;
    }
  }
  const messages = entries.filter((e) => e.type === "message").map((e) => e.message);
  const sigs = messages.map(messageSignature);
  let duplicateConsecutive = 0;
  for (let i = 1; i < sigs.length; i += 1) {
    if (sigs[i] === sigs[i - 1]) duplicateConsecutive += 1;
  }
  const seen = new Map();
  for (const s of sigs) seen.set(s, (seen.get(s) ?? 0) + 1);
  const duplicateGlobal = messages.length - seen.size;
  // Tool results must arrive when their tool_use id is still outstanding.
  const outstanding = new Set();
  let orderViolations = 0;
  for (const msg of messages) {
    const content = Array.isArray(msg?.content) ? msg.content : [];
    if (msg?.role === "assistant") {
      for (const p of content) {
        if (p?.type === "tool_use" && p.id) outstanding.add(p.id);
      }
    } else if (msg?.role === "tool" || msg?.role === "user") {
      for (const p of content) {
        if (p?.type === "tool_result") {
          if (outstanding.has(p.toolUseId)) outstanding.delete(p.toolUseId);
          else orderViolations += 1;
        }
      }
    }
  }
  return {
    entries: entries.length,
    messages: messages.length,
    assistantMessages: messages.filter((m) => m?.role === "assistant").length,
    toolMessages: messages.filter((m) => m?.role === "tool").length,
    usageEntries: entries.filter((e) => e.type === "usage").length,
    duplicateConsecutive,
    duplicateGlobal,
    orderViolations,
    parseErrors,
    sha256: sha256(raw),
    bytes: raw.length,
  };
}

export function makeReceipt(row, extra = {}) {
  const body = {
    run_id: row.run_id,
    ts: row.ts,
    surface: row.surface ?? "cli",
    task: row.task,
    kind: row.kind,
    arm: row.arm,
    model: row.model,
    provider: row.provider ?? null,
    base_url: row.base_url ?? null,
    bin: row.bin ?? null,
    bin_sha256: row.bin_sha256 ?? null,
    config_hash: row.config_hash ?? null,
    pass: row.pass,
    reason: row.reason,
    exit_code: row.exit_code ?? null,
    stop_reason: row.stop_reason ?? null,
    status: row.status ?? null,
    turns: row.turns ?? 0,
    input_tokens: row.input_tokens ?? 0,
    output_tokens: row.output_tokens ?? 0,
    cached_tokens: row.cached_tokens ?? 0,
    cost_usd: row.cost_usd ?? null,
    wall_s: row.wall_s ?? null,
    stream_sha256: row.stream_sha256 ?? null,
    session_sha256: row.session_sha256 ?? null,
    ...extra,
  };
  return { ...body, receipt_sha256: sha256(canonicalJSON(body)) };
}
