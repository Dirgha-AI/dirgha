#!/usr/bin/env node
/**
 * Nightly e2e live provider probes.
 *
 * For each provider whose API key is present in the environment, send a
 * minimal completion request and assert a non-empty response. Providers
 * without keys are skipped (reported as "skipped"), so the script never
 * fails on a missing secret — the nightly job alerts only on real probe
 * failures.
 *
 * Usage: node scripts/e2e-live-probe.mjs
 * Exit 0 if every configured probe passed; exit 1 otherwise.
 */

const TIMEOUT_MS = 30_000;

const probes = [
  {
    id: "anthropic",
    keyEnv: "ANTHROPIC_API_KEY",
    url: "https://api.anthropic.com/v1/messages",
    model: process.env.ANTHROPIC_PROBE_MODEL || "claude-haiku-4-5-20251001",
    headers: (key) => ({
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    }),
    body: (model) => ({
      model,
      max_tokens: 8,
      messages: [{ role: "user", content: "Reply with the single word: ok" }],
    }),
    extract: (json) => json?.content?.[0]?.text,
  },
  ...["openai", "deepseek", "cerebras"].map((id) => ({
    id,
    keyEnv:
      { openai: "OPENAI_API_KEY", deepseek: "DEEPSEEK_API_KEY", cerebras: "CEREBRAS_API_KEY" }[id],
    url: {
      openai: "https://api.openai.com/v1/chat/completions",
      deepseek: "https://api.deepseek.com/chat/completions",
      cerebras: "https://api.cerebras.ai/v1/chat/completions",
    }[id],
    model: process.env[`${id.toUpperCase()}_PROBE_MODEL`],
    headers: (key) => ({
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    }),
    body: (model) => ({
      model,
      max_tokens: 8,
      messages: [{ role: "user", content: "Reply with the single word: ok" }],
    }),
    extract: (json) => json?.choices?.[0]?.message?.content,
  })),
];

async function runProbe(probe) {
  const key = process.env[probe.keyEnv];
  if (!key) return { id: probe.id, status: "skipped", detail: `${probe.keyEnv} not set` };
  const model = probe.model || (await defaultModel(probe));
  if (!model) return { id: probe.id, status: "failed", detail: "no probe model configured" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(probe.url, {
      method: "POST",
      headers: probe.headers(key),
      body: JSON.stringify(probe.body(model)),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { id: probe.id, status: "failed", detail: `HTTP ${res.status}: ${await safeText(res)}` };
    }
    const json = await res.json();
    const text = probe.extract(json);
    if (typeof text !== "string" || text.trim().length === 0) {
      return { id: probe.id, status: "failed", detail: "empty completion" };
    }
    return { id: probe.id, status: "passed", detail: `model=${model}` };
  } catch (err) {
    return { id: probe.id, status: "failed", detail: String(err) };
  } finally {
    clearTimeout(timer);
  }
}

// OpenAI-compatible probes need a model name; default to each provider's
// cheapest catalogue model.
//
// The probe exists to prove the credential and the wire format work, so the
// smallest model is the right choice: it costs almost nothing and it is the id
// most likely to stay available. Every id below MUST exist in that provider's
// catalogue under src/providers/, or the probe reports a failure for a model
// that was never real. Two ids here previously did not exist (gpt-5.1,
// cerebras/gpt-oss-120b), so the nightly would have failed on its own typo.
async function defaultModel(probe) {
  if (probe.id === "openai") return "gpt-4o-mini"; // $0.15 / $0.60 per M tokens
  if (probe.id === "deepseek") return "deepseek-v4-flash"; // $0.07 / $0.28 per M tokens
  if (probe.id === "cerebras") return "llama-3.1-8b"; // free during the preview tier
  return undefined;
}

async function safeText(res) {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return "";
  }
}

const results = [];
for (const probe of probes) {
  const result = await runProbe(probe);
  results.push(result);
  console.log(`[${result.status}] ${result.id}: ${result.detail}`);
}

const failed = results.filter((r) => r.status === "failed");
console.log(
  `\n${results.filter((r) => r.status === "passed").length} passed, ` +
    `${failed.length} failed, ` +
    `${results.filter((r) => r.status === "skipped").length} skipped`,
);
process.exit(failed.length > 0 ? 1 : 0);
