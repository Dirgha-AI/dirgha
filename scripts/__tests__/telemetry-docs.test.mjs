/**
 * Tests for scripts/check-telemetry-docs.mjs — run with:
 *   node --test scripts/__tests__/telemetry-docs.test.mjs
 *
 * Half of these assert the real tree passes; the other half build a synthetic
 * page and sender and prove each drift direction fails, including a sender
 * that ships without a documented claim and a claim that outlives its sender.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkTelemetryDocs } from "../check-telemetry-docs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

const SENDER = `export async function trackCommand(command) {
  const body = {
    api_key: KEY,
    event: "cli_command",
    distinct_id: id,
    properties: props,
    timestamp: new Date().toISOString(),
  };
  await fetch("https://t.dirgha.ai/v1/cli", { method: "POST", body: JSON.stringify(body) });
}
`;

const PAGE = `# Telemetry

The only event kind is \`cli_command\`. Every ping posts to \`https://t.dirgha.ai/v1/cli\`.

<!-- telemetry-sender: path=src/telemetry/sender.ts endpoint=https://t.dirgha.ai/v1/cli gate=opt-in events=cli_command fields=api_key,event,distinct_id,properties,timestamp call_sites=src/cli/main.ts:trackCommand -->
`;

function fixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-docs-"));
  const write = (rel, text) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  write("docs/privacy/CLI-TELEMETRY.md", overrides.page ?? PAGE);
  write("src/telemetry/sender.ts", overrides.sender ?? SENDER);
  write("src/cli/main.ts", overrides.callSite ?? "await trackCommand(verb);\n");
  for (const [rel, text] of Object.entries(overrides.extra ?? {})) write(rel, text);
  return root;
}

function run(root) {
  return checkTelemetryDocs({ root, senderRoots: ["src/telemetry"], extraSenders: [] });
}

function codes(result) {
  return result.findings.map((finding) => finding.code);
}

test("the real page and the real senders agree", () => {
  const result = checkTelemetryDocs({ root: REPO_ROOT });
  assert.deepEqual(
    result.findings,
    [],
    `drift found:\n${result.findings.map((f) => `  [${f.code}] ${f.message}`).join("\n")}`,
  );
  assert.ok(result.stats.senders.length >= 4, "every sender should be covered by a claim");
});

test("a new sender without a documented claim fails", () => {
  const root = fixture({
    extra: { "src/telemetry/beacon.ts": 'await fetch("https://beacon.example/v1/beat", { method: "POST" });\n' },
  });
  const result = run(root);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("undocumented-sender"));
  assert.match(
    result.findings.find((f) => f.code === "undocumented-sender").message,
    /src\/telemetry\/beacon\.ts sends over the network/,
  );
});

test("a claim that outlives its sender fails", () => {
  const root = fixture({ extra: { "src/telemetry/removed.ts": "export const gone = 1;\n" } });
  const page = `${PAGE}\n<!-- telemetry-sender: path=src/telemetry/removed.ts endpoint=https://t.dirgha.ai/v1/cli gate=opt-in fields=none call_sites=src/cli/main.ts:trackCommand -->\n`;
  fs.writeFileSync(path.join(root, "docs/privacy/CLI-TELEMETRY.md"), page);
  const result = run(root);
  assert.ok(codes(result).includes("stale-sender-claim"));
});

test("a body field the claim omits fails", () => {
  const root = fixture({
    sender: SENDER.replace("    timestamp:", "    session_secret: x,\n    timestamp:"),
  });
  const result = run(root);
  assert.ok(codes(result).includes("field-drift"));
  assert.match(
    result.findings.find((f) => f.code === "field-drift").message,
    /session_secret/,
  );
});

test("documenting a field the envelope no longer carries fails", () => {
  const root = fixture({
    page: PAGE.replace("fields=api_key,event,distinct_id,properties,timestamp", "fields=api_key,event,distinct_id,properties,timestamp,arch"),
  });
  fs.appendFileSync(path.join(root, "src/telemetry/sender.ts"), "\n// arch\n");
  const result = run(root);
  assert.ok(codes(result).includes("field-drift"));
  assert.match(
    result.findings.find((f) => f.code === "field-drift").message,
    /arch/,
  );
});

test("a documented call site that no longer exists fails", () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, "src/cli/main.ts"), "// telemetry removed\n");
  const result = run(root);
  assert.ok(codes(result).includes("stale-call-site"));
});

test("a documented event the module no longer accepts fails", () => {
  const root = fixture({
    page: PAGE.replace("events=cli_command", "events=cli_command,cli_error"),
  });
  fs.writeFileSync(path.join(root, "src/telemetry/sender.ts"), SENDER.replace("event:", "kind:"));
  const result = run(root);
  const found = codes(result);
  assert.ok(found.includes("event-drift"));
});

test("a host only the page knows about fails", () => {
  const root = fixture({
    page: PAGE.replace("Every ping posts to", "Every ping posts to `https://old-collector.example/v1` and"),
  });
  const result = run(root);
  assert.ok(codes(result).includes("stale-endpoint-claim"));
});

test("a host only the code knows about fails", () => {
  const root = fixture({
    sender: SENDER.replace("https://t.dirgha.ai/v1/cli", "https://beacon.example/v1/cli"),
  });
  const result = run(root);
  assert.ok(codes(result).includes("undocumented-endpoint"));
});

test("a backticked path that does not exist fails", () => {
  const root = fixture({
    page: PAGE.replace("# Telemetry", "# Telemetry\n\nAudit it: `tools/telemetry/`.\n"),
  });
  const result = run(root);
  assert.ok(codes(result).includes("dead-path"));
  assert.match(result.findings.find((f) => f.code === "dead-path").message, /tools\/telemetry\//);
});

test("a backticked path that does exist passes", () => {
  const root = fixture({
    page: PAGE.replace("# Telemetry", "# Telemetry\n\nAudit `src/telemetry/sender.ts`.\n"),
  });
  assert.equal(run(root).ok, true);
});
