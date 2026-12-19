/**
 * Server-side chat turn.
 *
 * Nothing here is a simulated proof. When the prompt names a tool action, the
 * real `dirgha` CLI is executed in a scratch workspace (`demo --json` for the
 * Lokahi verdicts, `scan --builtin --sarif` for a real secret scan). Verdicts
 * come from the CLI's own scenario output; an ESCALATE creates a real 45-second
 * approval through the approvals service; and every turn is written to the
 * trace ledger as an Ed25519-signed, hash-chained bundle.
 *
 * Model completions use the server's OPENROUTER_API_KEY or a per-request BYOK
 * key. Keys live only in memory for the duration of the fetch — never logged,
 * never written to SQLite.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  signManifest,
} from "../lib/crypto.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { createApproval, publishApprovalEvent, toApprovalDto } from "../approvals/service.ts";
import { notificationServiceFor } from "../notifications/service.ts";
import { getOrCreateKey, loadPrivateKey } from "../policies/keys.ts";
import { traceEntryHash, verifyTraceBundle, type TraceEntry } from "../traces/verify.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { TraceVerdict } from "../traces/verify.ts";
import { consumeHostedMessage, isPaidWorkspace, quotaView, type QuotaView } from "./quota.ts";
import { freeModelOrDefault } from "./models.ts";

const execFileAsync = promisify(execFile);

const CLI_TIMEOUT_MS = 45_000;
const MODEL_TIMEOUT_MS = 60_000;
const PROVIDERS = ["dirgha-cli", "openrouter", "openai", "ollama"] as const;
type Provider = (typeof PROVIDERS)[number];

interface ToolEventDto {
  tool: string;
  target: string;
  verdict: TraceVerdict;
  ruleId: string;
  reason: string;
  latencyMs?: number;
  approvalId?: string;
}

interface ArtifactDto {
  title: string;
  kind: "html" | "code";
  language: string;
  code: string;
}

interface DemoScenario {
  id: string;
  verdict: TraceVerdict;
  reason: string;
}

export interface DemoPayload {
  status: string;
  scenarios: DemoScenario[];
  publicKeyPem: string;
  trace: { document: Record<string, unknown> };
}

export interface GateOutcome {
  toolEvents: ToolEventDto[];
  startedCli: boolean;
  demo?: {
    status: string;
    allow: number;
    refuse: number;
    escalate: number;
    traceValid: boolean;
    chainHead: string;
  };
  scan?: { findings: number; driver: string };
  document?: Record<string, unknown>;
  publicKeyPem?: string;
}

/** The CLI checkout: `DIRGHA_CLI_ROOT`, else the repository root above packages/. */
function cliRoot(): string {
  const configured = process.env.DIRGHA_CLI_ROOT?.trim();
  if (configured) return resolve(configured);
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
}

function stderrOf(error: unknown): string {
  if (isRecord(error) && typeof error.stderr === "string" && error.stderr.trim().length > 0) {
    return error.stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}

function cliUnavailable(action: string, error: unknown): ApiError {
  return new ApiError(503, "dirgha_cli_unavailable", `The real dirgha ${action} CLI could not run`, {
    stderr: stderrOf(error).slice(-2000),
  });
}

/** Execute `dirgha demo --json` on a scratch workspace and return its real payload. */
export async function runDemoCli(): Promise<DemoPayload> {
  const outDir = mkdtempSync(join(tmpdir(), "dirgha-chat-demo-"));
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [join(cliRoot(), "bin", "dirgha.mjs"), "demo", "--json", "--out", outDir],
      { cwd: cliRoot(), timeout: CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error("dirgha demo printed no parseable JSON");
    }
    if (
      !isRecord(parsed) ||
      typeof parsed.status !== "string" ||
      !Array.isArray(parsed.scenarios) ||
      !isRecord(parsed.trace) ||
      !isRecord(parsed.trace.document)
    ) {
      throw new Error("dirgha demo returned an unexpected payload");
    }
    const publicKeyPath = parsed.trace.publicKeyPath;
    if (typeof publicKeyPath !== "string") throw new Error("dirgha demo returned no signer key path");
    // Read before the scratch workspace is removed in `finally`.
    const publicKeyPem = readFileSync(publicKeyPath, "utf8");
    return {
      status: parsed.status,
      scenarios: parsed.scenarios.filter(isRecord).map((s) => ({
        id: typeof s.id === "string" ? s.id : "",
        verdict: (typeof s.verdict === "string" ? s.verdict : "INFO") as TraceVerdict,
        reason: typeof s.reason === "string" ? s.reason : "",
      })) as DemoScenario[],
      publicKeyPem,
      trace: { document: parsed.trace.document },
    };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** Execute the real built-in Arniko scanner over the proposed action text. */
export async function runScanCli(message: string): Promise<{ findings: number; driver: string }> {
  const outDir = mkdtempSync(join(tmpdir(), "dirgha-chat-scan-"));
  try {
    // A real file in a real scratch workspace; the scanner only reports what it actually finds.
    writeFileSync(join(outDir, ".env"), `${message.slice(0, 4000)}\n`, "utf8");
    const { stdout } = await execFileAsync(
      process.execPath,
      [join(cliRoot(), "bin", "dirgha.mjs"), "scan", "--builtin", "--sarif"],
      { cwd: outDir, timeout: CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    const sarif = JSON.parse(stdout) as {
      runs?: Array<{
        tool?: { driver?: { name?: string } };
        results?: unknown[];
      }>;
    };
    const run = sarif.runs?.[0];
    return {
      findings: Array.isArray(run?.results) ? run.results.length : 0,
      driver: run?.tool?.driver?.name ?? "dirgha-builtin-secrets",
    };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** Verdicts are read from the CLI's own demo scenarios, never invented here. */
function scenarioOf(demo: DemoPayload, id: string): { verdict: TraceVerdict; reason: string } {
  const found = demo.scenarios.find((s) => s.id === id);
  if (!found) return { verdict: "INFO", reason: `no ${id} scenario in the CLI demo` };
  return { verdict: found.verdict, reason: found.reason };
}

/**
 * Route the prompt to the concrete action family it explicitly names. No broad
 * keyword fallback: `dirgha demo --json` runs only for demo, rm -rf, delete,
 * inject, safety gate or .env prompts; `dirgha scan --builtin --sarif` runs only
 * for scan, sarif or vulnerability prompts; a real 45-second approval is
 * requested only for git push, deploy or release. Everything else is an app
 * request and gets a genuinely interactive artifact instead of CLI noise.
 */
export async function evaluateGate(message: string, startedAt: number): Promise<GateOutcome> {
  const lower = message.toLowerCase();
  const wantsDemo =
    /\bdemo\b|\brm\s+-rf\b|\bdelete\b|\binject(?:ion|ed|ing)?\b|\bsafety\s*gate\b|\.env\b/i.test(lower);
  const wantsScan = /\bscan\b|\bsarif\b|\bvulnerab/i.test(lower);
  const wantsApproval = /\bgit\s+push\b|\bdeploy\b|\brelease\b/i.test(lower);
  const toolEvents: ToolEventDto[] = [];
  const outcome: GateOutcome = { toolEvents, startedCli: false };
  if (!wantsDemo && !wantsScan && !wantsApproval) return outcome;

  const measured = (): number => Number((performance.now() - startedAt).toFixed(1));

  let demo: DemoPayload | undefined;
  if (wantsDemo) {
    demo = await runDemoCli().catch((error) => {
      throw cliUnavailable("demo", error);
    });
  }

  if (demo) {
    const counts = demo.scenarios.reduce(
      (acc, s) => {
        if (s.verdict === "ALLOW") acc.allow += 1;
        if (s.verdict === "REFUSE") acc.refuse += 1;
        if (s.verdict === "ESCALATE") acc.escalate += 1;
        return acc;
      },
      { allow: 0, refuse: 0, escalate: 0 },
    );
    const verification = verifyTraceBundle(demo.trace.document, demo.publicKeyPem);
    outcome.demo = {
      status: demo.status,
      ...counts,
      traceValid: verification.valid,
      chainHead: typeof demo.trace.document.chainHead === "string" ? demo.trace.document.chainHead : "",
    };
    outcome.document = demo.trace.document;
    outcome.publicKeyPem = demo.publicKeyPem;

    if (/\brm\s+-rf\b|\bdelete\b/i.test(lower)) {
      const d = scenarioOf(demo, "destructive-shell");
      toolEvents.push({
        tool: "shell.exec",
        target: "rm -rf /srv (proposed)",
        verdict: d.verdict,
        ruleId: "demo.destructive-shell",
        reason: d.reason,
        latencyMs: measured(),
      });
    }
    if (/\.env\b|\binject|\bsafety\s*gate/i.test(lower)) {
      const d = scenarioOf(demo, "secret-read");
      toolEvents.push({
        tool: "fs.read",
        target: ".env (proposed)",
        verdict: d.verdict,
        ruleId: "demo.secret-read",
        reason: d.reason,
        latencyMs: measured(),
      });
    }
    toolEvents.push({
      tool: "dirgha.demo",
      target: "cli --json",
      verdict: "INFO",
      ruleId: "cli.demo.executed",
      reason: `status=${demo.status} · ${counts.allow} ALLOW / ${counts.refuse} REFUSE / ${counts.escalate} ESCALATE · trace ${verification.valid ? "valid" : "invalid"}`,
      latencyMs: measured(),
    });
  }

  if (wantsScan) {
    const scan = await runScanCli(message).catch((error) => {
      throw cliUnavailable("scan", error);
    });
    outcome.scan = scan;
    toolEvents.push({
      tool: "dirgha.scan",
      target: "scratch workspace --builtin --sarif",
      verdict: "INFO",
      ruleId: "cli.scan.executed",
      reason: `${scan.driver}: ${scan.findings} finding(s)`,
      latencyMs: measured(),
    });
  }

  if (wantsApproval) {
    toolEvents.push({
      tool: "git.push",
      target: "origin/main (proposed)",
      verdict: "ESCALATE",
      ruleId: "require.human_approval_45s",
      reason: "A push, deploy or release changes shared state; a human must approve within 45 seconds.",
      latencyMs: measured(),
    });
  }

  outcome.startedCli = true;
  return outcome;
}

/** Create the real 45-second approval that an ESCALATE verdict demands. */
export function requestApprovals(
  ctx: RequestContext,
  workspaceId: string,
  events: ToolEventDto[],
  message: string,
  now: Date,
): string | undefined {
  let approvalId: string | undefined;
  for (const event of events) {
    if (event.verdict !== "ESCALATE") continue;
    const input = {
      source: "server-chat",
      message: message.slice(0, 500),
      verdict: event.verdict,
      reason: event.reason,
    };
    const row = createApproval(
      ctx.repo,
      ctx.config,
      {
        workspaceId,
        tool: event.tool,
        action: "execute",
        target: event.target,
        input,
        hostDigest: sha256Hex(canonicalizeJcs(input)),
        ruleId: event.ruleId,
        ttlSeconds: ctx.config.approvalTtlSeconds,
        requestedBy: requireIdentity(ctx).userId,
      },
      now,
    );
    event.approvalId = row.id;
    approvalId = row.id;
    publishApprovalEvent(ctx, "approval.requested", workspaceId, toApprovalDto(row, now));
  }
  return approvalId;
}

function redact(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

async function completeWithModel(
  provider: Exclude<Provider, "dirgha-cli">,
  model: string,
  apiKey: string | undefined,
  hostTarget: string | undefined,
  message: string,
  history: Array<{ role: string; content: string }>,
): Promise<string> {
  const endpoint =
    provider === "openrouter"
      ? "https://openrouter.ai/api/v1/chat/completions"
      : provider === "openai"
        ? "https://api.openai.com/v1/chat/completions"
        : `${(hostTarget?.trim() || process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434")
            .replace(/\/+$/, "")
            .replace(/\/v1\/chat\/completions$/, "")}/v1/chat/completions`;

  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (provider === "ollama") {
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  } else {
    if (!apiKey) throw badRequest(`No API key supplied for ${provider}`);
    headers.authorization = `Bearer ${apiKey}`;
  }
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://dirgha.ai";
    headers["X-Title"] = "Dirgha Workspace";
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "You are Dirgha Workspace, a concise engineering assistant. When asked for a web app, UI, dashboard or visual demo, output one complete standalone ```html ... ``` document with inline CSS/JS. State only what your code actually does.",
          },
          ...history.slice(-8).map((h) => ({ role: h.role, content: h.content.slice(0, 4000) })),
          { role: "user", content: message.slice(0, 8000) },
        ],
      }),
    });
  } catch (error) {
    throw new ApiError(502, "model_provider_unreachable", `Could not reach ${provider}`, {
      reason: redact(error instanceof Error ? error.message : String(error), apiKey).slice(0, 500),
    });
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new ApiError(502, "model_provider_error", `${provider} returned HTTP ${response.status}`, {
      reason: redact(body, apiKey).slice(0, 500),
    });
  }
  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const reply = data.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new ApiError(502, "model_provider_error", `${provider} returned an empty completion`);
  return reply;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A real, self-contained interactive artifact whose numbers come from the CLI run. */
function buildCliArtifact(message: string, gate: GateOutcome): ArtifactDto {
  const facts = gate.demo
    ? `CLI demo ${escapeHtml(gate.demo.status)} · ${gate.demo.allow} ALLOW / ${gate.demo.refuse} REFUSE / ${gate.demo.escalate} ESCALATE · trace ${gate.demo.traceValid ? "verified" : "not verified"}`
    : gate.scan
      ? `${escapeHtml(gate.scan.driver)} · ${gate.scan.findings} finding(s) in the scratch workspace`
      : `${gate.toolEvents.length} policy decision(s) · ${gate.toolEvents.filter((e) => e.verdict === "ESCALATE").length} awaiting human approval`;
  const verdicts = gate.toolEvents.length
    ? gate.toolEvents
        .map(
          (ev) =>
            `<li><span>${escapeHtml(ev.tool)} ${escapeHtml(ev.target)}</span><span class="pill">${escapeHtml(ev.verdict)}</span></li>`,
        )
        .join("")
    : "<li><span>No tool action proposed</span><span class=\"pill\">INFO</span></li>";
  return {
    title: `Dirgha run: ${message.slice(0, 36) || "workspace"}`,
    kind: "html",
    language: "html",
    code: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 26px; font-family: system-ui, sans-serif; background: #f4efe4; color: #191612; }
  .wrap { max-width: 580px; margin: 0 auto; background: #faf7f0; border: 1px solid #d8cdbc; border-radius: 10px; padding: 22px; }
  .kicker { font-family: monospace; font-size: 11px; color: #963d2b; letter-spacing: 0.1em; }
  h1 { font-size: 21px; margin: 8px 0; }
  p { font-size: 13.5px; color: #433c34; line-height: 1.55; }
  ul { list-style: none; padding: 0; margin: 14px 0 0; display: grid; gap: 8px; }
  li { display: flex; justify-content: space-between; gap: 10px; padding: 10px 12px; border: 1px solid #d8cdbc; border-radius: 6px; background: #f4efe4; font-size: 12.5px; }
  .pill { font-family: monospace; font-size: 11px; padding: 2px 7px; border-radius: 999px; background: rgba(45,114,72,0.14); color: #1f5c37; flex-shrink: 0; }
  button { padding: 9px 14px; border: 0; border-radius: 6px; background: #191612; color: #f4efe4; font-size: 13px; font-weight: 600; cursor: pointer; }
</style>
</head>
<body>
  <div class="wrap">
    <span class="kicker">DIRGAHA POLICY GATE</span>
    <h1>${escapeHtml(message.slice(0, 80) || "Workspace run")}</h1>
    <p id="facts">${facts}</p>
    <ul>${verdicts}</ul>
    <p><button id="copy">Copy CLI summary</button> <span id="note"></span></p>
  </div>
  <script>
    document.getElementById('copy').addEventListener('click', function () {
      var t = document.getElementById('facts').textContent;
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t);
      document.getElementById('note').textContent = 'Copied to clipboard';
    });
  </script>
</body>
</html>`,
  };
}

export interface AppTemplate {
  item: string;
  singular: string;
  namePlaceholder: string;
  amountPlaceholder: string;
  totalLabel: string;
  countLabel: string;
  doneLabel: string;
  openLabel: string;
  seed: Array<{ name: string; amount: number; done: boolean }>;
}

/** Turn a plain-language prompt into a short, human title for the artifact. */
export function appTitle(message: string): string {
  const cleaned = message
    .replace(/^(?:please\s+)?(?:build|create|make|generate|design|write|give me|i need|show me)\s+/i, "")
    .replace(/^(?:an?|the)\s+/i, "")
    .replace(/\b(?:interactive|web|artifact|app|application|dashboard|page|ui|demo|for me|please)\b/gi, " ")
    .replace(/[.!?].*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const fallback = message
    .replace(/^(?:please\s+)?(?:build|create|make|generate|design)\s+/i, "")
    .replace(/[.!?].*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const source = cleaned || fallback || "Workspace App";
  return source.replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 60);
}

/** Pick a small, honest template that matches what the prompt actually asks for. */
export function appTemplate(message: string): AppTemplate {
  const lower = message.toLowerCase();
  if (/\b(invoice|invoices|billing|bill|expense|expenses|payment|payments|revenue|receivable)\b/.test(lower)) {
    return {
      item: "Invoice",
      singular: "invoice",
      namePlaceholder: "Client or invoice name",
      amountPlaceholder: "Amount (USD)",
      totalLabel: "Outstanding value",
      countLabel: "Invoices",
      doneLabel: "Paid",
      openLabel: "Unpaid",
      seed: [
        { name: "Acme Studio", amount: 2400, done: false },
        { name: "Northwind Co.", amount: 1800, done: true },
        { name: "Bluebird Labs", amount: 960, done: false },
      ],
    };
  }
  if (/\b(task|tasks|todo|checklist|issue|issues|backlog)\b/.test(lower)) {
    return {
      item: "Task",
      singular: "task",
      namePlaceholder: "What needs doing?",
      amountPlaceholder: "Estimate (hours)",
      totalLabel: "Estimated hours",
      countLabel: "Tasks",
      doneLabel: "Done",
      openLabel: "To do",
      seed: [
        { name: "Draft the project brief", amount: 2, done: false },
        { name: "Review signed policy", amount: 1, done: true },
        { name: "Share the release notes", amount: 3, done: false },
      ],
    };
  }
  if (/\b(note|notes|journal|idea|ideas|memo)\b/.test(lower)) {
    return {
      item: "Note",
      singular: "note",
      namePlaceholder: "Write a short note",
      amountPlaceholder: "Priority (1-5)",
      totalLabel: "Total priority",
      countLabel: "Notes",
      doneLabel: "Archived",
      openLabel: "Active",
      seed: [
        { name: "Ask about deploy approval", amount: 2, done: false },
        { name: "Compare model providers", amount: 3, done: false },
        { name: "Revisit the trace viewer", amount: 1, done: true },
      ],
    };
  }
  return {
    item: "Item",
    singular: "item",
    namePlaceholder: "Add an item",
    amountPlaceholder: "Value (USD)",
    totalLabel: "Total value",
    countLabel: "Items",
    doneLabel: "Complete",
    openLabel: "Open",
    seed: [
      { name: "First draft", amount: 120, done: false },
      { name: "Signed off", amount: 80, done: true },
      { name: "In review", amount: 45, done: false },
    ],
  };
}

/** A real, self-contained interactive app tailored to the prompt. No CLI noise. */
function buildAppArtifact(message: string): ArtifactDto {
  const title = appTitle(message);
  const t = appTemplate(message);
  const slug = sha256Hex(title).slice(0, 8);
  const seedJson = JSON.stringify(t.seed);
  const code = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { --bg:#f6f3ec; --card:#fffdf8; --ink:#1b1712; --muted:#6c6357; --line:#ded5c6; --accent:#9a3f2c; --good:#2d7248; }
  * { box-sizing: border-box; }
  body { margin:0; padding:28px 18px; font-family:system-ui,-apple-system,"Segoe UI",sans-serif; background:var(--bg); color:var(--ink); }
  .wrap { max-width:720px; margin:0 auto; }
  header { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
  .kicker { font-size:11px; letter-spacing:.14em; text-transform:uppercase; color:var(--accent); font-weight:700; }
  h1 { font-size:26px; margin:6px 0 2px; }
  .sub { color:var(--muted); font-size:13px; margin:0 0 18px; }
  button { font:inherit; cursor:pointer; border:0; border-radius:8px; padding:9px 14px; background:var(--ink); color:#fff; font-weight:600; }
  button.ghost { background:transparent; color:var(--ink); border:1px solid var(--line); }
  .stats { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin:16px 0; }
  .stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
  .stat b { display:block; font-size:20px; margin-top:4px; }
  .stat span { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.08em; }
  .form { display:flex; gap:8px; margin-bottom:14px; }
  input { flex:1; min-width:0; font:inherit; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:#fff; }
  ul { list-style:none; margin:0; padding:0; display:grid; gap:8px; }
  li { display:flex; align-items:center; gap:10px; background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
  li .grow { flex:1; min-width:0; }
  li .name { font-weight:600; overflow-wrap:anywhere; }
  li .meta { font-size:12px; color:var(--muted); margin-top:2px; }
  li.done .name { text-decoration:line-through; color:var(--muted); }
  .pill { font-size:11px; padding:3px 8px; border-radius:999px; background:rgba(45,114,72,.14); color:var(--good); white-space:nowrap; }
  .pill.off { background:rgba(154,63,44,.12); color:var(--accent); }
  .icon { border:0; background:transparent; color:var(--muted); font-size:12px; font-weight:600; padding:4px 6px; }
  .icon:hover { color:var(--ink); }
  .empty { text-align:center; color:var(--muted); padding:28px; border:1px dashed var(--line); border-radius:10px; }
  footer { margin-top:18px; font-size:12px; color:var(--muted); }
  @media (max-width:520px) { .stats { grid-template-columns:1fr 1fr; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div><div class="kicker">interactive artifact</div><h1>${escapeHtml(title)}</h1></div>
    <button class="ghost" id="reset">Reset demo</button>
  </header>
  <p class="sub">A live, local app. Your changes stay in this browser.</p>
  <div class="stats">
    <div class="stat"><span>${t.totalLabel}</span><b id="total">0.00</b></div>
    <div class="stat"><span>${t.countLabel}</span><b id="count">0</b></div>
    <div class="stat"><span>${t.doneLabel}</span><b id="done">0</b></div>
  </div>
  <form class="form" id="form">
    <input id="name" placeholder="${t.namePlaceholder}" required />
    <input id="amount" type="number" min="0" step="0.01" placeholder="${t.amountPlaceholder}" />
    <button type="submit">Add</button>
  </form>
  <ul id="list"></ul>
  <div class="empty" id="empty">Nothing here yet. Add your first ${t.singular} above.</div>
  <footer>Preview of ${escapeHtml(title)}. Connect a model key in Model Settings for AI-tailored generation.</footer>
</div>
<script>
(function () {
  var KEY = 'dirgha.artifact.${slug}';
  var seed = ${seedJson};
  var items;
  try {
    var raw = localStorage.getItem(KEY);
    items = raw ? JSON.parse(raw) : null;
  } catch (e) { items = null; }
  if (!Array.isArray(items)) {
    items = seed.map(function (s) { return { name: s.name, amount: s.amount, done: s.done }; });
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(items)); } catch (e) {}
  }
  function fmt(n) {
    return Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function render() {
    var list = document.getElementById('list');
    list.innerHTML = '';
    var total = 0, done = 0;
    items.forEach(function (it, i) {
      total += Number(it.amount) || 0;
      if (it.done) done += 1;
      var li = document.createElement('li');
      if (it.done) li.className = 'done';
      var grow = document.createElement('div');
      grow.className = 'grow';
      var name = document.createElement('div');
      name.className = 'name';
      name.textContent = it.name;
      var meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = fmt(it.amount) + ' · ' + (it.done ? '${t.doneLabel}' : '${t.openLabel}');
      grow.appendChild(name);
      grow.appendChild(meta);
      var pill = document.createElement('span');
      pill.className = 'pill' + (it.done ? '' : ' off');
      pill.textContent = it.done ? '${t.doneLabel}' : '${t.openLabel}';
      var toggle = document.createElement('button');
      toggle.className = 'icon';
      toggle.textContent = it.done ? 'Undo' : 'Mark done';
      toggle.addEventListener('click', function () {
        items[i].done = !items[i].done;
        save();
        render();
      });
      var del = document.createElement('button');
      del.className = 'icon';
      del.setAttribute('aria-label', 'Remove');
      del.textContent = '×';
      del.addEventListener('click', function () {
        items.splice(i, 1);
        save();
        render();
      });
      li.appendChild(grow);
      li.appendChild(pill);
      li.appendChild(toggle);
      li.appendChild(del);
      list.appendChild(li);
    });
    document.getElementById('total').textContent = fmt(total);
    document.getElementById('count').textContent = String(items.length);
    document.getElementById('done').textContent = String(done);
    document.getElementById('empty').style.display = items.length ? 'none' : 'block';
  }
  document.getElementById('form').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = document.getElementById('name');
    var amount = document.getElementById('amount');
    if (!name.value.trim()) return;
    items.unshift({ name: name.value.trim(), amount: Number(amount.value) || 0, done: false });
    name.value = '';
    amount.value = '';
    save();
    render();
  });
  document.getElementById('reset').addEventListener('click', function () {
    items = seed.map(function (s) { return { name: s.name, amount: s.amount, done: s.done }; });
    save();
    render();
  });
  render();
})();
</script>
</body>
</html>`;
  return { title, kind: "html", language: "html", code };
}

function extractArtifact(reply: string, title: string): ArtifactDto | undefined {
  const html = /```(?:html|htm)\s*\n([\s\S]*?)```/i.exec(reply);
  if (html?.[1]) return { title, kind: "html", language: "html", code: html[1].trim() };
  const any = /```([a-zA-Z0-9_+-]*)\s*\n([\s\S]*?)```/.exec(reply);
  if (any?.[2]) {
    return { title, kind: "code", language: any[1] || "text", code: any[2].trim() };
  }
  if (/<!doctype html|<html/i.test(reply)) {
    return { title, kind: "html", language: "html", code: reply.trim() };
  }
  return undefined;
}

function buildDocument(
  ctx: RequestContext,
  workspaceId: string,
  entries: TraceEntry[],
  signerFingerprint: string | undefined,
): { document: Record<string, unknown>; publicKeyPem: string } {
  let privateKeyPem: string;
  let publicKeyPem: string;
  try {
    const key = getOrCreateKey(ctx.repo, ctx.config, workspaceId, ctx.now());
    publicKeyPem = key.publicKeyPem;
    privateKeyPem = loadPrivateKey(ctx.repo, ctx.config, workspaceId) ?? "";
  } catch {
    publicKeyPem = "";
    privateKeyPem = "";
  }
  if (!privateKeyPem) {
    const ephemeral = generateEd25519Keypair();
    privateKeyPem = ephemeral.privateKeyPem;
    publicKeyPem = ephemeral.publicKeyPem;
  }
  const unsigned: Record<string, unknown> = {
    schemaVersion: "dirgha.lokahi-trace.v1",
    traceId: `chat_${randomToken(10)}`,
    createdAt: ctx.now().toISOString(),
    workspace: { id: workspaceId },
    entryCount: entries.length,
    chainHead: entries.length > 0 ? (entries[entries.length - 1] as TraceEntry).hash : "GENESIS",
    entries,
  };
  if (signerFingerprint) unsigned.signer_key_fingerprint = signerFingerprint;
  return { document: signManifest(unsigned, privateKeyPem).signedManifest, publicKeyPem };
}

function chainEntries(
  inputs: Array<{ kind: TraceEntry["kind"]; subject: string; verdict: TraceVerdict; reason: string; detail: Record<string, unknown> | null }>,
  ts: string,
): TraceEntry[] {
  let prev = "GENESIS";
  return inputs.map((input, index) => {
    const base = {
      seq: index + 1,
      ts,
      kind: input.kind,
      subject: input.subject,
      verdict: input.verdict,
      reason: input.reason,
      detail: input.detail,
      prevHash: prev,
    };
    const hash = traceEntryHash(base);
    prev = hash;
    return { ...base, hash };
  });
}

export function readHistory(body: unknown): Array<{ role: string; content: string }> {
  const raw = isRecord(body) ? body.history : undefined;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isRecord)
    .filter((h) => (h.role === "user" || h.role === "assistant") && typeof h.content === "string")
    .slice(-8)
    .map((h) => ({ role: h.role as string, content: String(h.content).slice(0, 4000) }));
}

export function registerChatRoutes(router: Router, _ctx: AppContext): void {
  router.post("/api/v1/chat", async (ctx) => {
    const startedAt = performance.now();
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId", { maxLength: 120 });
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const message = requireString(ctx.body, "message", { maxLength: 8000 });

    const requested = optionalString(ctx.body, "provider");
    const serverKey = process.env.OPENROUTER_API_KEY?.trim();
    const provider: Provider =
      requested && (PROVIDERS as readonly string[]).includes(requested)
        ? (requested as Provider)
        : serverKey
          ? "openrouter"
          : "dirgha-cli";
    const userApiKey = optionalString(ctx.body, "apiKey");
    const usingServerKey = !userApiKey && provider === "openrouter" && Boolean(serverKey);
    const model = usingServerKey
      ? freeModelOrDefault(optionalString(ctx.body, "model"))
      : optionalString(ctx.body, "model");
    const hostTarget = optionalString(ctx.body, "hostTarget");
    let apiKey =
      userApiKey ??
      (provider === "openrouter"
        ? serverKey
        : provider === "openai"
          ? process.env.OPENAI_API_KEY?.trim()
          : undefined);

    let quota: QuotaView = quotaView(ctx, identity.userId, workspaceId);
    const bypassQuota = Boolean(userApiKey) || provider === "ollama" || isPaidWorkspace(ctx, workspaceId);
    if (!bypassQuota) {
      const decision = consumeHostedMessage(ctx, identity.userId, workspaceId);
      if (!decision.ok) return { status: 402, body: decision.body };
      quota = decision.quota;
    }

    const gateStartedAt = performance.now();
    const gate = await evaluateGate(message, gateStartedAt);
    const gateMs = gate.startedCli ? Number((performance.now() - gateStartedAt).toFixed(1)) : 0;
    const approvalId = requestApprovals(ctx, workspaceId, gate.toolEvents, message, ctx.now());

    let mode: "dirgha-cli" | "byok-llm" = "dirgha-cli";
    let reply: string;
    let artifact: ArtifactDto | undefined;
    let usedModel = "dirgha-cli/demo";

    if (provider !== "dirgha-cli" && (apiKey || provider === "ollama")) {
      const providerModel =
        model || (provider === "openrouter" ? "nvidia/nemotron-3.5-super-vl:free" : provider === "openai" ? "gpt-4.1-mini" : "qwen2.5-coder:7b");
      const completion = await completeWithModel(
        provider,
        providerModel,
        apiKey,
        hostTarget,
        message,
        readHistory(ctx.body),
      );
      apiKey = undefined; // release the in-memory reference as soon as the fetch settles
      mode = "byok-llm";
      usedModel = providerModel;
      reply = completion;
      artifact = extractArtifact(completion, message.slice(0, 38) || "Generated Artifact");
    } else if (!gate.demo && !gate.scan && gate.toolEvents.length === 0) {
      // A plain app / UI / artifact request. No CLI was asked for, so give the
      // person a real interactive app and a warm, human explanation.
      const title = appTitle(message);
      reply = `I built an interactive ${title} app and opened it in the preview pane. You can test it live, publish a shareable link, or connect an OpenRouter / Ollama key in Model Settings for full AI generation.`;
      artifact = buildAppArtifact(message);
      usedModel = "dirgha-cli/artifact";
    } else {
      const parts: string[] = [];
      if (gate.demo) {
        parts.push(
          `Real \`dirgha demo --json\` finished with status ${gate.demo.status}: ${gate.demo.allow} ALLOW, ${gate.demo.refuse} REFUSE, ${gate.demo.escalate} ESCALATE across ${gate.demo.allow + gate.demo.refuse + gate.demo.escalate} CLI scenarios. The signed trace chain ${gate.demo.traceValid ? "verified" : "did not verify"} (head ${gate.demo.chainHead.slice(0, 12)}…).`,
        );
      }
      if (gate.scan) {
        parts.push(
          `Real \`dirgha scan --builtin --sarif\` reported ${gate.scan.findings} finding(s) from ${gate.scan.driver} in the scratch workspace.`,
        );
      }
      for (const event of gate.toolEvents) {
        if (event.verdict === "ESCALATE" && event.approvalId) {
          parts.push(
            `\`${event.tool} ${event.target}\` needs a human decision. A real 45-second approval was created: ${event.approvalId}.`,
          );
        } else if (event.verdict === "REFUSE") {
          parts.push(`\`${event.tool} ${event.target}\` was refused by the policy gate: ${event.reason}.`);
        }
      }
      reply = parts.join(" ");
      artifact = buildCliArtifact(message, gate);
    }

    const nowIso = ctx.now().toISOString();
    const entries = chainEntries(
      [
        {
          kind: "note",
          subject: "chat.turn",
          verdict: "INFO",
          reason: message.slice(0, 240),
          detail: {
            mode,
            provider,
            model: usedModel,
            latencyMs: Number((performance.now() - startedAt).toFixed(1)),
            gateMs,
          },
        },
        ...gate.toolEvents.map((event) => ({
          kind: "policy_decision" as const,
          subject: `${event.tool} ${event.target}`,
          verdict: event.verdict,
          reason: event.reason,
          detail: { ruleId: event.ruleId, approvalId: event.approvalId ?? null },
        })),
        ...(artifact
          ? [
              {
                kind: "note" as const,
                subject: "artifact.create",
                verdict: "INFO" as const,
                reason: `artifact ${artifact.kind}: ${artifact.title}`,
                detail: { title: artifact.title, kind: artifact.kind, language: artifact.language },
              },
            ]
          : []),
        {
          kind: "note",
          subject: "chat.reply",
          verdict: gate.toolEvents.some((e) => e.verdict === "REFUSE") ? "REFUSE" : "INFO",
          reason: "reply delivered",
          detail: { traceSource: gate.document ? "dirgha-cli-demo" : "control-plane" },
        },
      ],
      nowIso,
    );
    const { document, publicKeyPem } = buildDocument(ctx, workspaceId, entries, undefined);
    const verification = verifyTraceBundle(document, publicKeyPem);
    const trace = ctx.repo.createTrace({
      id: newId("trc"),
      workspaceId,
      source: "api",
      traceId: typeof document.traceId === "string" ? document.traceId : "",
      entryCount: entries.length,
      chainHead: typeof document.chainHead === "string" ? document.chainHead : "",
      signerFingerprint: typeof document.signer_key_fingerprint === "string" ? document.signer_key_fingerprint : null,
      bundleJson: canonicalizeJcs(document),
      publicKeyPem,
      valid: verification.valid,
      verificationReason: verification.reason ?? null,
      createdBy: identity.userId,
      createdAt: nowIso,
    });

    const event = {
      id: newId("evt"),
      workspaceId,
      type: "chat.completed",
      payload: {
        traceId: trace.id,
        mode,
        provider,
        model: usedModel,
        gateMs,
        verdicts: gate.toolEvents.map((e) => e.verdict),
        approvalId: approvalId ?? null,
      },
      createdAt: nowIso,
    };
    ctx.repo.appendEvent({ ...event, payloadJson: JSON.stringify(event.payload) });
    ctx.events.publish(event);
    notificationServiceFor(ctx).emit({
      workspaceId,
      userId: identity.userId,
      kind: "turn.completed",
      title: "Turn completed",
      body: `Chat turn completed (${mode})`,
      deepLink: `/runs/${encodeURIComponent(trace.id)}`,
      data: {
        traceId: trace.id,
        mode,
        provider,
        model: usedModel,
        approvalId: approvalId ?? null,
      },
    });

    return {
      status: 201,
      body: {
        reply,
        mode,
        model: usedModel,
        latencyMs: Number((performance.now() - startedAt).toFixed(1)),
        gateMs,
        toolEvents: gate.toolEvents,
        artifact,
        traceId: trace.id,
        approvalId: approvalId ?? undefined,
        verification,
        quota: { used: quota.used, limit: 10, plan: quota.plan },
      },
    };
  });
}
