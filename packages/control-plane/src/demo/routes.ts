/**
 * Zero-key demo run.
 *
 * The endpoint does not simulate the proof: it executes the installed
 * `dirgha demo --stack` CLI (`demo --stack --json --out <tmp>`), then
 * independently re-verifies the trace bundle the CLI produced with this
 * package's own verifier before it is written to the ledger. When the CLI
 * cannot run, the caller gets a 503 and the captured stderr - never a
 * fabricated PASS. (`--stack` selects the zero-key manifest proof; the default
 * `dirgha demo` is the offline gate/receipt proof, which has no trace bundle.)
 */

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { canonicalizeJcs, newId, randomToken } from "../lib/crypto.ts";
import { isRecord, optionalString } from "../http/context.ts";
import { ApiError, forbidden } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireRole, requireWorkspaceRole } from "../http/guards.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { parseTraceEntries, verifyTraceBundle, type TraceEntry } from "../traces/verify.ts";

const execFileAsync = promisify(execFile);
const DEMO_TIMEOUT_MS = 120_000;

interface CliDemoResult {
  status: "PASS" | "FAIL";
  manifest: Record<string, unknown>;
  approver: Record<string, unknown>;
  scenarios: Array<Record<string, unknown>>;
  escalation: Record<string, unknown>;
  trace: {
    document: Record<string, unknown>;
    publicKeyPath: string;
    signerKeyFingerprint?: string;
  };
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
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return error instanceof Error ? error.message : String(error);
}

interface CliDemoRun {
  result: CliDemoResult;
  publicKeyPem: string;
}

async function runDemoCli(): Promise<CliDemoRun> {
  const root = cliRoot();
  const outDir = mkdtempSync(join(tmpdir(), "dirgha-cp-demo-"));
  try {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        process.execPath,
        [join(root, "bin", "dirgha.mjs"), "demo", "--stack", "--json", "--out", outDir],
        { cwd: root, timeout: DEMO_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      ));
    } catch (error) {
      throw new ApiError(503, "demo_cli_unavailable", "The dirgha demo CLI could not run", {
        stderr: stderrOf(error).slice(-4000),
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new ApiError(503, "demo_cli_unavailable", "The dirgha demo CLI printed no parseable JSON", {
        stdout: stdout.slice(-2000),
      });
    }
    if (
      !isRecord(parsed) ||
      !isRecord(parsed.trace) ||
      !isRecord(parsed.trace.document) ||
      typeof parsed.trace.publicKeyPath !== "string"
    ) {
      throw new ApiError(503, "demo_cli_unavailable", "The dirgha demo CLI returned an unexpected payload");
    }
    const result = parsed as unknown as CliDemoResult;
    const publicKeyPem = readFileSync(result.trace.publicKeyPath, "utf8");
    return { result, publicKeyPem };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/**
 * Resolve the workspace the demo trace belongs to: the token's bound workspace,
 * the requested one, the caller's first workspace, or a fresh "Demo workspace".
 */
function resolveWorkspace(ctx: RequestContext, identity: ReturnType<typeof requireIdentity>): string {
  const requested = optionalString(ctx.body, "workspaceId");
  if (identity.kind === "token") {
    if (!identity.workspaceId) throw forbidden("API token is not bound to a workspace");
    if (requested && requested !== identity.workspaceId) {
      throw forbidden("API token is bound to another workspace");
    }
    requireRole(identity, "approver");
    return identity.workspaceId;
  }
  if (requested) {
    requireWorkspaceRole(ctx, identity, requested, "approver");
    return requested;
  }
  const existing = ctx.repo.listWorkspacesForUser(identity.userId)[0];
  if (existing) return existing.id;

  const createdAt = ctx.now().toISOString();
  const workspace = ctx.repo.createWorkspace({
    id: newId("wsp"),
    name: "Demo workspace",
    slug: `demo-workspace-${randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}`,
    createdBy: identity.userId,
    createdAt,
  });
  return workspace.id;
}

export function registerDemoRoutes(router: Router, _ctx: AppContext): void {
  router.post("/api/v1/demo/run", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = resolveWorkspace(ctx, identity);

    const { result, publicKeyPem } = await runDemoCli();
    const document = result.trace.document;
    const verification = verifyTraceBundle(document, publicKeyPem);
    const entries = parseTraceEntries(document) as TraceEntry[];
    const createdAt = ctx.now().toISOString();

    const row = ctx.repo.createTrace({
      id: newId("trc"),
      workspaceId,
      source: "demo",
      traceId: typeof document.traceId === "string" ? document.traceId : "",
      entryCount: entries.length,
      chainHead: typeof document.chainHead === "string" ? document.chainHead : "",
      signerFingerprint:
        typeof document.signer_key_fingerprint === "string" ? document.signer_key_fingerprint : null,
      bundleJson: canonicalizeJcs(document),
      publicKeyPem,
      valid: verification.valid,
      verificationReason: verification.reason ?? null,
      createdBy: identity.userId,
      createdAt,
    });

    const event = {
      id: newId("evt"),
      workspaceId,
      type: "demo.completed",
      payload: {
        traceId: row.id,
        bundleTraceId: row.traceId,
        status: result.status,
        entryCount: row.entryCount,
        chainHead: row.chainHead,
        valid: row.valid === 1,
        scenarios: Array.isArray(result.scenarios) ? result.scenarios.length : 0,
      },
      createdAt,
    };
    ctx.repo.appendEvent({ ...event, payloadJson: JSON.stringify(event.payload) });
    ctx.events.publish(event);

    return {
      body: {
        run: { id: row.id, traceId: row.traceId, createdAt, status: result.status },
        manifest: result.manifest,
        approver: result.approver,
        scenarios: Array.isArray(result.scenarios) ? result.scenarios : [],
        escalation: result.escalation,
        trace: {
          id: row.id,
          traceId: row.traceId,
          entryCount: row.entryCount,
          chainHead: row.chainHead,
          signerKeyFingerprint: row.signerFingerprint,
          publicKeyPem,
          entries,
          document,
        },
        verification,
      },
    };
  });
}
