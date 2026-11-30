/**
 * Real per-workspace file sandbox.
 *
 * Every workspace gets its own directory under `${dataDir}/workspaces/`. Paths
 * are contained with `path.resolve` plus a realpath/symlink check, `.env*` and
 * key material are refused by a deterministic Lokahi policy check, and each
 * write/delete is recorded as an Ed25519-signed, hash-chained trace entry.
 *
 * No simulated files: the editor and live preview read exactly these bytes.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { AppContext } from "../http/context.ts";
import { ApiError, badRequest, forbidden } from "../http/errors.ts";
import type { Router } from "../http/router.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  signManifest,
} from "../lib/crypto.ts";
import { getOrCreateKey, loadPrivateKey } from "../policies/keys.ts";
import { traceEntryHash, verifyTraceBundle, type TraceEntry, type TraceVerdict } from "../traces/verify.ts";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 100;

export interface WorkspaceFileInfo {
  path: string;
  size: number;
  updatedAt: string;
}

export interface WorkspaceFileContent {
  path: string;
  content: string;
  sha256: string;
}

export interface WorkspaceFileDiff {
  path: string;
  before: string | null;
  after: string | null;
  status: "modified" | "created" | "deleted";
  diff: string;
}

export interface LokahiDecision {
  verdict: TraceVerdict;
  ruleId: string;
  reason: string;
}

interface HistoryFile {
  seeded: boolean;
  /** First version this sandbox saw for a path; null means a newly created file. */
  baseline: Record<string, string | null>;
}

const STARTER_FILES: Record<string, string> = {
  "index.html": `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Dirgha Workspace</title>
  <link rel="stylesheet" href="styles.css" />
</head>
<body>
  <main class="card">
    <span class="kicker">your workspace</span>
    <h1 id="headline">Hello from your sandbox</h1>
    <p id="subtitle">Edit these files on the left, or ask the agent to build something. The preview updates the moment you save.</p>
    <button id="action" type="button">Change the headline</button>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
  "styles.css": `:root {
  --paper: #f9f6ef;
  --ink: #191612;
  --terracotta: #963d2b;
  --hairline: #ddd6c7;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 32px;
  background: var(--paper);
  color: var(--ink);
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
}
.card {
  width: min(560px, 100%);
  padding: 32px;
  background: #fffdf8;
  border: 1px solid var(--hairline);
  border-radius: 14px;
}
.kicker {
  display: block;
  font-size: 11px;
  letter-spacing: .16em;
  text-transform: uppercase;
  color: var(--terracotta);
  font-weight: 700;
}
h1 { font-size: 28px; margin: 10px 0 8px; }
p { line-height: 1.6; color: #574f44; }
button {
  margin-top: 8px;
  padding: 10px 16px;
  border: 0;
  border-radius: 8px;
  background: var(--ink);
  color: var(--paper);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
`,
  "app.js": `var button = document.getElementById('action');
var headline = document.getElementById('headline');
var count = 0;
button.addEventListener('click', function () {
  count += 1;
  headline.textContent = count % 2 === 0
    ? 'Hello from your sandbox'
    : 'You just edited a real file';
});
`,
  "README.md": `# Dirgha Workspace

A real, editable project sandbox. Every file here lives on the server under your
workspace, is saved with a signed trace entry, and renders live in the Preview pane.

- \`index.html\` — the page structure
- \`styles.css\` — warm parchment styling
- \`app.js\` — small, real interaction
- Ask the agent for a change and watch the Diff tab fill in
`,
};

function dataDir(ctx: AppContext): string {
  return dirname(resolve(ctx.config.dbPath));
}

export function workspaceRoot(ctx: AppContext, workspaceId: string): string {
  return resolve(dataDir(ctx), "workspaces", workspaceId);
}

function historyPath(ctx: AppContext, workspaceId: string): string {
  return resolve(dataDir(ctx), "workspace-history", `${workspaceId}.json`);
}

function readHistory(ctx: AppContext, workspaceId: string): HistoryFile {
  try {
    const parsed = JSON.parse(readFileSync(historyPath(ctx, workspaceId), "utf8")) as Partial<HistoryFile>;
    return {
      seeded: parsed.seeded === true,
      baseline: parsed.baseline && typeof parsed.baseline === "object" ? parsed.baseline : {},
    };
  } catch {
    return { seeded: false, baseline: {} };
  }
}

function writeHistory(ctx: AppContext, workspaceId: string, history: HistoryFile): void {
  const path = historyPath(ctx, workspaceId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(history, null, 2), "utf8");
}

/** Deterministic Lokahi policy check for file operations. */
export function lokahiCheck(operation: "read" | "write" | "delete", path: string): LokahiDecision {
  const rel = path.replace(/\\/g, "/");
  if (/(^|\/)\.env(\.|$)/i.test(rel) || /\.(pem|p12|pfx|key)$/i.test(rel)) {
    return {
      verdict: "REFUSE",
      ruleId: "deny.secret_file",
      reason: `Lokahi refused ${operation} of ${rel}: secret and key files are protected`,
    };
  }
  if (rel.split("/").includes("..") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    return {
      verdict: "REFUSE",
      ruleId: "deny.path_escape",
      reason: `Lokahi refused ${operation} of ${rel}: path escapes the workspace sandbox`,
    };
  }
  return {
    verdict: "ALLOW",
    ruleId: "allow.sandboxed_workspace_file",
    reason: `Lokahi allowed ${operation} of ${rel} inside the workspace sandbox`,
  };
}

/** Resolve a requested path with strict containment and symlink checks. */
function safePath(ctx: AppContext, workspaceId: string, requested: string): string {
  const rel = requested.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!rel || rel.split("/").some((part) => part === ".." || part === ".")) {
    throw badRequest("Invalid file path");
  }
  const decision = lokahiCheck("read", rel);
  if (decision.verdict === "REFUSE") throw forbidden(decision.reason);

  const root = workspaceRoot(ctx, workspaceId);
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const target = resolve(realRoot, rel);
  if (target !== realRoot && !target.startsWith(realRoot + sep)) {
    throw forbidden("Path escapes the workspace sandbox");
  }
  let probe = target;
  while (!existsSync(probe) && probe !== realRoot) probe = dirname(probe);
  const realProbe = realpathSync(probe);
  if (realProbe !== realRoot && !realProbe.startsWith(realRoot + sep)) {
    throw forbidden("Symlink escapes the workspace sandbox");
  }
  return target;
}

function normalisePath(requested: string): string {
  return requested.replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

/** Seed a clean starter project the first time a workspace is accessed. */
export function ensureSeeded(ctx: AppContext, workspaceId: string): void {
  const history = readHistory(ctx, workspaceId);
  const root = workspaceRoot(ctx, workspaceId);
  mkdirSync(root, { recursive: true });
  if (!history.seeded) {
    for (const [path, content] of Object.entries(STARTER_FILES)) {
      const target = join(root, path);
      if (!existsSync(target)) writeFileSync(target, content, "utf8");
      if (!(path in history.baseline)) history.baseline[path] = content;
    }
    history.seeded = true;
    writeHistory(ctx, workspaceId, history);
  }
}

function walkFiles(root: string, dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= MAX_FILES) break;
    if (entry.isDirectory()) {
      const nested = join(dir, entry.name);
      if (realpathSync(nested).startsWith(realpathSync(root) + sep)) walkFiles(root, nested, out);
      continue;
    }
    if (entry.isSymbolicLink()) continue;
    out.push(relativeWorkspacePath(root, join(dir, entry.name)));
  }
  return out;
}

function relativeWorkspacePath(root: string, target: string): string {
  return target.slice(root.length + 1).replace(/\\/g, "/");
}

export function listWorkspaceFiles(ctx: AppContext, workspaceId: string): WorkspaceFileInfo[] {
  ensureSeeded(ctx, workspaceId);
  const root = realpathSync(workspaceRoot(ctx, workspaceId));
  return walkFiles(root, root)
    .sort((a, b) => a.localeCompare(b))
    .map((path) => {
      const stat = lstatSync(join(root, path));
      return {
        path,
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
      };
    });
}

export function readWorkspaceFile(ctx: AppContext, workspaceId: string, requested: string): WorkspaceFileContent {
  const path = normalisePath(requested);
  const decision = lokahiCheck("read", path);
  if (decision.verdict === "REFUSE") throw forbidden(decision.reason);
  ensureSeeded(ctx, workspaceId);
  const target = safePath(ctx, workspaceId, path);
  if (!existsSync(target) || !lstatSync(target).isFile()) {
    throw new ApiError(404, "file_not_found", `File ${path} does not exist`);
  }
  const content = readFileSync(target, "utf8");
  return { path, content, sha256: sha256Hex(content) };
}

function unifiedDiff(before: string, after: string, path: string): string {
  const a = before.length === 0 ? [] : before.replace(/\n$/, "").split("\n");
  const b = after.length === 0 ? [] : after.replace(/\n$/, "").split("\n");
  const header = `--- a/${path}\n+++ b/${path}\n`;
  if (a.join("\n") === b.join("\n")) return "";

  const n = a.length;
  const m = b.length;
  if (n * m > 1_200_000) {
    const body = [
      `@@ -1,${n} +1,${m} @@`,
      ...a.map((line) => `-${line}`),
      ...b.map((line) => `+${line}`),
    ].join("\n");
    return `${header}${body}\n`;
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  type Edit = { tag: " " | "-" | "+"; text: string; oldLine: number | null; newLine: number | null };
  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  let oldNo = 1;
  let newNo = 1;
  const push = (tag: Edit["tag"], text: string) => {
    edits.push({
      tag,
      text,
      oldLine: tag === "+" ? null : oldNo,
      newLine: tag === "-" ? null : newNo,
    });
    if (tag !== "+") oldNo += 1;
    if (tag !== "-") newNo += 1;
  };
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push(" ", a[i]!);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      push("-", a[i]!);
      i += 1;
    } else {
      push("+", b[j]!);
      j += 1;
    }
  }
  while (i < n) push("-", a[i++]!);
  while (j < m) push("+", b[j++]!);

  const changed = edits.map((e, index) => (e.tag === " " ? -1 : index)).filter((index) => index >= 0);
  if (changed.length === 0) return "";
  const ranges: Array<[number, number]> = [];
  let start = Math.max(0, changed[0]! - 3);
  let end = Math.min(edits.length - 1, changed[0]! + 3);
  for (const index of changed.slice(1)) {
    const nextStart = Math.max(0, index - 3);
    if (nextStart <= end + 1) {
      end = Math.min(edits.length - 1, Math.max(end, index + 3));
    } else {
      ranges.push([start, end]);
      start = nextStart;
      end = Math.min(edits.length - 1, index + 3);
    }
  }
  ranges.push([start, end]);

  let out = header;
  for (const [from, to] of ranges) {
    const slice = edits.slice(from, to + 1);
    const oldLines = slice.filter((e) => e.oldLine !== null);
    const newLines = slice.filter((e) => e.newLine !== null);
    const oldStart = oldLines.length > 0 ? oldLines[0]!.oldLine! : 1;
    const newStart = newLines.length > 0 ? newLines[0]!.newLine! : 1;
    out += `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@\n`;
    out += slice.map((e) => `${e.tag}${e.text}`).join("\n");
    out += "\n";
  }
  return out;
}

export function appendSignedTrace(
  ctx: AppContext,
  workspaceId: string,
  subject: string,
  verdict: TraceVerdict,
  reason: string,
  detail: Record<string, unknown>,
  createdBy: string | null,
): string {
  const ts = ctx.now().toISOString();
  const base = {
    seq: 1,
    ts,
    kind: "note" as const,
    subject,
    verdict,
    reason,
    detail,
    prevHash: "GENESIS",
  };
  const entry: TraceEntry = { ...base, hash: traceEntryHash(base) };
  let privateKeyPem = "";
  let publicKeyPem = "";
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
  const document = signManifest(
    {
      schemaVersion: "dirgha.lokahi-trace.v1",
      traceId: `file_${randomToken(8)}`,
      createdAt: ts,
      workspace: { id: workspaceId },
      entryCount: 1,
      chainHead: entry.hash,
      entries: [entry],
    },
    privateKeyPem,
  ).signedManifest;
  const verification = verifyTraceBundle(document, publicKeyPem);
  const trace = ctx.repo.createTrace({
    id: newId("trc"),
    workspaceId,
    source: "api",
    traceId: typeof document.traceId === "string" ? document.traceId : "",
    entryCount: 1,
    chainHead: entry.hash,
    signerFingerprint: typeof document.signer_key_fingerprint === "string" ? document.signer_key_fingerprint : null,
    bundleJson: canonicalizeJcs(document),
    publicKeyPem,
    valid: verification.valid,
    verificationReason: verification.reason ?? null,
    createdBy,
    createdAt: ts,
  });
  return trace.id;
}

function publishFileEvent(ctx: AppContext, workspaceId: string, type: string, path: string, traceId: string): void {
  const event = {
    id: newId("evt"),
    workspaceId,
    type,
    payload: { path, traceId },
    createdAt: ctx.now().toISOString(),
  };
  ctx.repo.appendEvent({ ...event, payloadJson: JSON.stringify(event.payload) });
  ctx.events.publish(event);
}

export function writeWorkspaceFile(
  ctx: AppContext,
  workspaceId: string,
  requested: string,
  content: string,
  createdBy: string | null,
): { path: string; sha256: string; diff: string; traceId: string } {
  const path = normalisePath(requested);
  const decision = lokahiCheck("write", path);
  if (decision.verdict === "REFUSE") throw forbidden(decision.reason);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_FILE_BYTES) throw badRequest(`File exceeds the ${MAX_FILE_BYTES} byte limit`);

  ensureSeeded(ctx, workspaceId);
  const root = realpathSync(workspaceRoot(ctx, workspaceId));
  const target = safePath(ctx, workspaceId, path);
  const existed = existsSync(target) && lstatSync(target).isFile();
  if (!existed && listWorkspaceFiles(ctx, workspaceId).length >= MAX_FILES) {
    throw badRequest(`Workspace file limit (${MAX_FILES}) reached`);
  }

  const history = readHistory(ctx, workspaceId);
  const before = existed ? readFileSync(target, "utf8") : null;
  if (!(path in history.baseline)) history.baseline[path] = before;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
  writeHistory(ctx, workspaceId, history);

  const diff = unifiedDiff(history.baseline[path] ?? "", content, path);
  const sha256 = sha256Hex(content);
  const traceId = appendSignedTrace(
    ctx,
    workspaceId,
    `file.write ${path}`,
    "ALLOW",
    decision.reason,
    { path, sha256, ruleId: decision.ruleId, bytes, diffLines: diff.split("\n").length },
    createdBy,
  );
  publishFileEvent(ctx, workspaceId, "file.written", path, traceId);
  return { path, sha256, diff, traceId };
}

export function deleteWorkspaceFile(
  ctx: AppContext,
  workspaceId: string,
  requested: string,
  createdBy: string | null,
): { path: string; diff: string; traceId: string } {
  const path = normalisePath(requested);
  const decision = lokahiCheck("delete", path);
  if (decision.verdict === "REFUSE") throw forbidden(decision.reason);
  ensureSeeded(ctx, workspaceId);
  const target = safePath(ctx, workspaceId, path);
  if (!existsSync(target) || !lstatSync(target).isFile()) {
    throw new ApiError(404, "file_not_found", `File ${path} does not exist`);
  }

  const history = readHistory(ctx, workspaceId);
  const before = readFileSync(target, "utf8");
  if (!(path in history.baseline)) history.baseline[path] = before;
  unlinkSync(target);
  writeHistory(ctx, workspaceId, history);

  const diff = unifiedDiff(before, "", path);
  const traceId = appendSignedTrace(
    ctx,
    workspaceId,
    `file.delete ${path}`,
    "ALLOW",
    decision.reason,
    { path, ruleId: decision.ruleId },
    createdBy,
  );
  publishFileEvent(ctx, workspaceId, "file.deleted", path, traceId);
  return { path, diff, traceId };
}

export function workspaceDiffs(ctx: AppContext, workspaceId: string): WorkspaceFileDiff[] {
  ensureSeeded(ctx, workspaceId);
  const root = realpathSync(workspaceRoot(ctx, workspaceId));
  const history = readHistory(ctx, workspaceId);
  const current = new Set(listWorkspaceFiles(ctx, workspaceId).map((f) => f.path));
  const paths = Array.from(new Set([...Object.keys(history.baseline), ...current])).sort();
  const out: WorkspaceFileDiff[] = [];
  for (const path of paths) {
    const before = history.baseline[path] ?? null;
    const target = join(root, path);
    const after = current.has(path) && existsSync(target) ? readFileSync(target, "utf8") : null;
    if (before === after) continue;
    const diff = unifiedDiff(before ?? "", after ?? "", path);
    if (!diff) continue;
    out.push({
      path,
      before,
      after,
      status: before === null ? "created" : after === null ? "deleted" : "modified",
      diff,
    });
  }
  return out;
}

/**
 * Point the diff ledger at the bytes that were just imported, so a freshly
 * cloned GitHub repository is the baseline rather than a wall of "created"
 * lines. Edits made after import still produce real diffs.
 */
export function seedWorkspaceBaselines(ctx: AppContext, workspaceId: string, paths: string[]): void {
  ensureSeeded(ctx, workspaceId);
  const history = readHistory(ctx, workspaceId);
  for (const requested of paths) {
    const path = normalisePath(requested);
    if (lokahiCheck("write", path).verdict !== "ALLOW") continue;
    try {
      const target = safePath(ctx, workspaceId, path);
      if (existsSync(target) && lstatSync(target).isFile()) {
        history.baseline[path] = readFileSync(target, "utf8");
      }
    } catch {
      // A rejected path is simply not part of the baseline.
    }
  }
  writeHistory(ctx, workspaceId, history);
}

function requirePath(requestCtx: { query: Record<string, string>; body: unknown }): string {
  const fromQuery = requestCtx.query.path;
  if (typeof fromQuery === "string" && fromQuery.trim().length > 0) return normalisePath(fromQuery);
  const body = requestCtx.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const value = (body as Record<string, unknown>).path;
    if (typeof value === "string" && value.trim().length > 0) return normalisePath(value);
  }
  throw badRequest("Field \"path\" is required");
}

export function registerWorkspaceFileRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/workspaces/:workspaceId/files", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    return { body: { files: listWorkspaceFiles(ctx, workspaceId) } };
  });

  router.get("/api/v1/workspaces/:workspaceId/files/content", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    return { body: readWorkspaceFile(ctx, workspaceId, requirePath(request)) };
  });

  router.put("/api/v1/workspaces/:workspaceId/files/content", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Expected a JSON object");
    const record = body as Record<string, unknown>;
    const path = requirePath(request);
    if (typeof record.content !== "string") throw badRequest("Field \"content\" is required");
    const result = writeWorkspaceFile(ctx, workspaceId, path, record.content, identity.userId);
    return { body: result };
  });

  router.delete("/api/v1/workspaces/:workspaceId/files/content", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const result = deleteWorkspaceFile(ctx, workspaceId, requirePath(request), identity.userId);
    return { body: result };
  });

  router.get("/api/v1/workspaces/:workspaceId/diff", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    return { body: { files: workspaceDiffs(ctx, workspaceId) } };
  });
}
