/**
 * End-to-end demonstration of the team layer, over real HTTP against a real
 * SQLite file:
 *
 *   1. owner + teammate, a run record carrying a signed, tamper-able trace
 *   2. a share token read with no cookie at all
 *   3. HTML and JSON export, and the exported trace verified offline
 *   4. tamper the exported trace and watch the same verifier reject it
 *   5. invite over the seat limit, invite accepted for an existing account
 *   6. an approval routed to a person, and one that expires unowned
 *   7. a comment thread on a trace entry, resolved
 *
 * Usage: node scripts/team-demo.ts
 */

import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { createApp } from "../src/app.ts";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  sha256Hex,
  signManifest,
  type Ed25519Keypair,
} from "../src/lib/crypto.ts";
import { verifyTraceBundle } from "../src/traces/verify.ts";

const PASSWORD = "correct-horse-battery-staple";
const run = mkdtempSync(join(tmpdir(), "dirgha-team-demo-"));
mkdirSync(join(run, "artifacts"), { recursive: true });

function log(step: string, detail: unknown = ""): void {
  console.log(`\n=== ${step}`);
  if (detail !== "") console.log(typeof detail === "string" ? detail : JSON.stringify(detail, null, 2));
}

const config = { ...loadConfig({ DIRGHA_MASTER_KEY: "demo-master-key-not-a-secret-0123456789abcdef" } as NodeJS.ProcessEnv), dbPath: join(run, "demo.sqlite"), secureCookies: false };
const repo = new Repository(config.dbPath);
const events = new EventBus();
const app = createApp({ config, repo, events });
const server = createServer((request, response) => void app.handle(request, response));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

interface Reply {
  status: number;
  body: any;
  cookie: string;
  csrf: string;
}

async function call(method: string, path: string, options: { body?: unknown; session?: Reply } = {}): Promise<Reply> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.session) {
    headers.cookie = options.session.cookie;
    headers["x-dirgha-csrf"] = options.session.csrf;
  }
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* html export */
  }
  const rawCookies = response.headers.getSetCookie();
  const cookie = rawCookies.map((value) => value.split(";")[0]).join("; ");
  const csrf = /dirgha_csrf=([^;]+)/.exec(cookie)?.[1] ?? "";
  return { status: response.status, body, cookie, csrf };
}

function assertStatus(reply: Reply, expected: number, label: string): void {
  if (reply.status !== expected) {
    throw new Error(`${label} returned ${reply.status}: ${JSON.stringify(reply.body)}`);
  }
}

// ── 1. real accounts and a workspace ────────────────────────────────────────
const suffix = Date.now().toString(36);
const owner = await call("POST", "/api/v1/auth/register", {
  body: { email: `owner-${suffix}@example.test`, password: PASSWORD, name: "Owner" },
});
assertStatus(owner, 201, "register owner");
const workspace = await call("POST", "/api/v1/workspaces", { body: { name: "Demo workspace" }, session: owner });
assertStatus(workspace, 201, "create workspace");
const workspaceId = workspace.body.workspace.id;
log("1. registered owner and workspace", { workspaceId, owner: owner.body.user.email });

// ── 2. a signed trace, and a run record around it ───────────────────────────
const keys: Ed25519Keypair = generateEd25519Keypair();
const verdicts = ["ALLOW", "REFUSE", "ESCALATE"] as const;
const reasons = [
  "workspace edit allowed: packages/control-plane/src/runs/routes.ts",
  "destructive shell refused: rm -rf /work/app",
  "network egress escalated to approver",
];
let prev = "GENESIS";
const entries = reasons.map((reason, index) => {
  const unsigned = {
    seq: index + 1,
    ts: new Date(Date.UTC(2026, 10, 30, 9, 0, index)).toISOString(),
    kind: "policy_decision",
    subject: `demo-scenario-${index + 1}`,
    verdict: verdicts[index] as string,
    reason,
    detail: { rule: `rule-${index + 1}` } as Record<string, unknown> | null,
    prevHash: prev,
  };
  const hash = sha256Hex(canonicalizeJcs(unsigned));
  prev = hash;
  return { ...unsigned, hash };
});
const document = {
  schemaVersion: "dirgha.lokahi-trace.v1",
  traceId: `trace_${suffix}`,
  createdAt: new Date(Date.UTC(2026, 10, 30, 9, 0, 0)).toISOString(),
  entries,
  entryCount: entries.length,
  chainHead: prev,
};
const trace = signManifest(document, keys.privateKeyPem).signedManifest;

const createdRun = await call("POST", "/api/v1/runs", {
  session: owner,
  body: {
    workspaceId,
    title: "Ship the token drawer",
    verdicts: [
      { id: "typecheck", status: "pass", detail: "tsc --noEmit exited 0" },
      { id: "unit-tests", status: "pass", detail: "128 passing" },
      { id: "trace-verify", status: "fail", detail: "chain broken at index 2" },
    ],
    trace,
    publicKeyPem: keys.publicKeyPem,
    transcript: "owner: fix the drawer\nagent: done — 2 files changed, 1 test added",
    artifacts: [{ name: "trace.json", path: join(run, "artifacts", "trace.json") }],
  },
});
assertStatus(createdRun, 201, "create run");
const runId = createdRun.body.run.id;
log("2. run record created", {
  runId,
  outcome: createdRun.body.run.outcome,
  counts: createdRun.body.run.counts,
  traceValid: createdRun.body.run.trace.verification.valid,
  entriesChecked: createdRun.body.run.trace.verification.checkedCount,
});

// ── 3. share it, then read it with no cookie at all ─────────────────────────
const share = await call("POST", `/api/v1/runs/${runId}/share`, {
  session: owner,
  body: { expiresInSeconds: 3600 },
});
assertStatus(share, 201, "mint share");
const shared = await fetch(share.body.url, { headers: { accept: "application/json" } });
const sharedBody: any = await shared.json();
log("3. shared link read with no credential", {
  url: share.body.url.replace(/drs_[0-9A-Za-z]+/, `drs_${"*".repeat(8)}`),
  status: shared.status,
  title: sharedBody.record.title,
  outcome: sharedBody.record.outcome,
  transcriptShared: typeof sharedBody.record.transcript === "string",
  workspaceMetadataLeaked: Object.keys(sharedBody.record).filter((key) =>
    ["workspaceId", "workspace", "members"].includes(key),
  ),
});

const redacted = await call("POST", `/api/v1/runs/${runId}/share`, { session: owner, body: { redact: true } });
const redactedRead = await (await fetch(redacted.body.url, { headers: { accept: "application/json" } })).json();
log("3b. redacted share", {
  transcript: (redactedRead as any).record.transcript,
  artifactPath: (redactedRead as any).record.artifacts[0].path,
  verdictsKept: (redactedRead as any).record.counts,
  traceStillVerifiable: (redactedRead as any).record.trace.verification.valid,
});

// ── 4. export HTML and JSON ─────────────────────────────────────────────────
const html = await call("GET", `/api/v1/runs/${runId}/export?format=html`, { session: owner });
assertStatus(html, 200, "export html");
const htmlPath = join(run, "artifacts", `${runId}.html`);
writeFileSync(htmlPath, String(html.body), "utf8");
const exported = await call("GET", `/api/v1/runs/${runId}/export?format=json`, { session: owner });
assertStatus(exported, 200, "export json");
const jsonPath = join(run, "artifacts", `${runId}.json`);
writeFileSync(jsonPath, JSON.stringify(exported.body, null, 2), "utf8");
log("4. exports written", { htmlPath, jsonPath, htmlBytes: String(html.body).length, schemaVersion: exported.body.schemaVersion });

// ── 5. verify the exported trace offline, then tamper it ────────────────────
const offline = verifyTraceBundle(exported.body.trace.document, exported.body.trace.publicKeyPem);
log("5. exported trace verified offline", offline);
if (!offline.valid) throw new Error("the exported trace did not verify");

const tamperedDocument = JSON.parse(JSON.stringify(exported.body.trace.document));
tamperedDocument.entries[1].verdict = "ALLOW";
tamperedDocument.entries[1].reason = "nothing to see here";
const tamperedResult = verifyTraceBundle(tamperedDocument, exported.body.trace.publicKeyPem);
log("5b. same verifier against a tampered copy of the export", tamperedResult);
if (tamperedResult.valid) throw new Error("a tampered trace verified — the check is worthless");

const viaApi = await call("POST", "/api/v1/traces/verify", {
  session: owner,
  body: { trace: exported.body.trace.document, publicKeyPem: exported.body.trace.publicKeyPem },
});
log("5c. the same document through POST /api/v1/traces/verify", viaApi.body);

// ── 6. invites and seats ───────────────────────────────────────────────────
const teammateEmail = `dev-${suffix}@example.test`;
const invite = await call("POST", `/api/v1/workspaces/${workspaceId}/invites`, {
  session: owner,
  body: { email: teammateEmail, role: "approver" },
});
assertStatus(invite, 201, "create invite");
const seatState = await call("GET", `/api/v1/workspaces/${workspaceId}/invites`, { session: owner });
log("6. invite minted", { inviteId: invite.body.invite.id, seats: seatState.body.seats });

const accepted = await call("POST", "/api/v1/auth/accept-invite", {
  body: { token: invite.body.token, password: PASSWORD, name: "Dev" },
});
assertStatus(accepted, 200, "accept invite");
const teammate = accepted as Reply;
log("6b. invite accepted, session issued", { user: accepted.body.user.email, workspace: accepted.body.workspace });

// Over-limit: fill the remaining community seats, then ask for one more.
for (let index = 0; index < 3; index += 1) {
  const filled = await call("POST", `/api/v1/workspaces/${workspaceId}/invites`, {
    session: owner,
    body: { email: `fill-${index}-${suffix}@example.test`, role: "viewer" },
  });
  assertStatus(filled, 201, `fill seat ${index}`);
}
const overLimit = await call("POST", `/api/v1/workspaces/${workspaceId}/invites`, {
  session: owner,
  body: { email: `overflow-${suffix}@example.test`, role: "viewer" },
});
log("6c. sixth seat refused", { status: overLimit.status, error: overLimit.body.error });

// ── 7. approval routing and expired_unowned ────────────────────────────────
const actionInput = { command: "rm -rf /work/app", cwd: "/work/app" };
const approvalBody = {
  workspaceId,
  tool: "shell",
  action: "exec",
  target: "build-host-01",
  input: actionInput,
  hostDigest: sha256Hex(canonicalizeJcs(actionInput)),
};
const routed = await call("POST", "/api/v1/approvals", {
  session: owner,
  body: { ...approvalBody, assigneeUserId: teammate.body.user.id, notify: "email" },
});
assertStatus(routed, 201, "routed approval");
log("7. approval routed to a person", {
  id: routed.body.approval.id,
  assigneeUserId: routed.body.approval.assigneeUserId,
  notify: routed.body.approval.notify,
  notifyStatus: routed.body.approval.notifyStatus,
  notifyReason: routed.body.approval.notifyReason,
});

const unowned = await call("POST", "/api/v1/approvals", { session: owner, body: { ...approvalBody, ttlSeconds: 1 } });
assertStatus(unowned, 201, "unowned approval");
repo.db
  .prepare("UPDATE approvals SET expires_at = ? WHERE id = ?")
  .run(new Date(Date.now() - 5_000).toISOString(), unowned.body.approval.id);
const expiredList = await call("GET", `/api/v1/approvals?workspaceId=${workspaceId}&status=expired_unowned`, {
  session: owner,
});
log("7b. unowned approval expired, and the audit can name it", {
  id: unowned.body.approval.id,
  status: expiredList.body.approvals.map((row: any) => ({ id: row.id, status: row.status })),
});

// ── 8. comments on a trace entry, resolved ─────────────────────────────────
const parent = await call("POST", `/api/v1/runs/${runId}/comments`, {
  session: teammate,
  body: { targetKind: "entry", targetId: "2", body: "This REFUSE is the real finding." },
});
assertStatus(parent, 201, "comment on entry");
const reply = await call("POST", `/api/v1/runs/${runId}/comments`, {
  session: owner,
  body: { targetKind: "entry", targetId: "2", body: "Agreed — keeping it.", replyTo: parent.body.comment.id },
});
assertStatus(reply, 201, "reply");
const resolved = await call("POST", `/api/v1/comments/${parent.body.comment.id}/resolve`, { session: teammate });
assertStatus(resolved, 200, "resolve");
const thread = await call("GET", `/api/v1/runs/${runId}/comments`, { session: owner });
log("8. comment thread", thread.body.comments.map((row: any) => ({
  id: row.id,
  target: `${row.targetKind}:${row.targetId ?? "-"}`,
  replyTo: row.replyTo,
  author: row.authorEmail,
  resolved: row.resolvedAt !== null,
})));

log("done", { artifacts: join(run, "artifacts"), database: config.dbPath });
server.close();
repo.close();
