/**
 * `dirgha approvals` — one approval center for the CLI (UN4).
 *
 * Subcommands:
 *   list [--status=…] [--kind=…] [--workspace=…] [--requester=…] [--json]
 *   show <id> [--json]
 *   request --kind=… --tool=… --action=… --target=… --summary=… [--json]
 *   approve <id> [--reason=…] [--idempotency-key=…] [--step-up=<method>:<proof>] [--json]
 *   step-up [--for=<id>] [--method=local-confirm] [--ttl=<seconds>] [--confirm] [--json]
 *   deny <id> …        (alias: refuse)
 *   cancel <id> [--reason=…] [--idempotency-key=…] [--json]
 *   wait <id> [--timeout=…] [--poll=…] [--json]
 *   verify [--json]
 *
 * By default the queue is the local hash-chained store at
 * `~/.dirgha/approvals/queue.jsonl`. Set `--url`, `--token`, `--workspace`
 * (or DIRGHA_CONTROL_PLANE_URL / DIRGHA_CONTROL_PLANE_TOKEN /
 * DIRGHA_WORKSPACE_ID) to read and decide the control-plane queue instead.
 * Every decision writes an append-only audit entry with secrets redacted.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  APPROVAL_KINDS,
  APPROVAL_RISK_LEVELS,
  APPROVAL_STATUSES,
  type ApprovalKind,
  type ApprovalQuorumConfig,
  type ApprovalRequester,
  type ApprovalRequesterKind,
  type ApprovalRiskLevel,
  type ApprovalStatus,
  type ApprovalStepUpProof,
  type QuorumVerifier,
} from "../../approvals/model.js";
import {
  createHttpApprovalAdapter,
  createLocalApprovalAdapter,
  type ApprovalQueueAdapter,
} from "../../approvals/adapters.js";
import { createLocalApprovalStore } from "../../approvals/store.js";
import { createS2QuorumVerifier, parseQuorumSpec } from "../../approvals/quorum.js";
import { createDurableApprovalWaiter } from "../../approvals/wait.js";
import type { ApproverKeyRegistration } from "../../safety/approval-contract.js";
import type { S2ApprovalTicket } from "../../safety/lokahi-conformance.js";

function usage(): string {
  return `usage: dirgha approvals <command> [options]

One approval center: list, inspect, request, decide, cancel and verify.

Commands:
  list [--status=<${APPROVAL_STATUSES.join("|")}>] [--kind=<kind>] [--workspace=<id>] [--requester=<id>] [--json]
  show <id> [--json]
  request --kind=<kind> --tool=<name> --action=<verb> --target=<target> --summary=<text>
          [--requester=<id>] [--requester-kind=agent|avatar|user|module] [--risk=low|medium|high|critical]
          [--ttl=<seconds>] [--step-up=<method,method>] [--diff-ref=<ref>] [--context-ref=<ref>]
          [--input=<json>] [--quorum=<m>-of-<n>] [--workspace=<id>] [--json]
  approve <id> [--reason=<text>] [--decider=<id>] [--idempotency-key=<key>]
          [--step-up=<method>:<proof>] [--ticket=<s2-ticket.json>]
          [--trusted-approvers=<registrations.json>] [--json]
          (--ticket is verified only for approvals requested with --quorum)
  step-up [--for=<id>] [--method=local-confirm] [--ttl=<seconds>] [--operator=<id>] [--confirm] [--json]
          (local mode: records an explicit step-up grant; high-risk kinds
           spend/release/policy_override/data_export require one before approve)
  deny <id> [--reason=<text>] [--decider=<id>] [--idempotency-key=<key>] [--json]
  cancel <id> [--reason=<text>] [--decider=<id>] [--idempotency-key=<key>] [--json]
  wait <id> [--timeout=<ms>] [--poll=<ms>] [--trusted-approvers=<registrations.json>] [--json]
  verify [--json]

Kinds: ${APPROVAL_KINDS.join(", ")}
Remote mode: --url=<control-plane> --token=<drg_...> --workspace=<wsp_...>
  (or DIRGHA_CONTROL_PLANE_URL / DIRGHA_CONTROL_PLANE_TOKEN / DIRGHA_WORKSPACE_ID)
`;
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function writeJson(value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message: string, json: boolean, extra: Record<string, unknown> = {}): number {
  if (json) {
    writeJson({ ok: false, error: { code: "invalid_request", message }, ...extra });
  } else {
    stderr.write(`error: ${message}\n`);
  }
  return 1;
}

function readJsonFlag(
  flags: Record<string, string | boolean>,
  name: string,
  cwd: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const raw = flagString(flags, name);
  if (!raw) return { ok: true, value: undefined };
  const path = resolve(cwd, raw);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return {
      ok: false,
      error: `cannot read --${name} file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: `--${name} file ${path} is not valid JSON` };
  }
}

function parseTrustedApprovers(value: unknown): ApproverKeyRegistration[] | { error: string } {
  const raw = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { approvers?: unknown }).approvers)
      ? (value as { approvers: unknown[] }).approvers
      : null;
  if (!raw) return { error: "--trusted-approvers must be a JSON array of { approverId, publicKeyPem }" };
  const out: ApproverKeyRegistration[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      return { error: "--trusted-approvers entries must be objects" };
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.approverId !== "string" || typeof row.publicKeyPem !== "string") {
      return { error: "--trusted-approvers entries need string approverId and publicKeyPem" };
    }
    out.push({ approverId: row.approverId, publicKeyPem: row.publicKeyPem });
  }
  if (out.length === 0) return { error: "--trusted-approvers is empty" };
  return out;
}

function resolveAdapter(
  flags: Record<string, string | boolean>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { adapter: ApprovalQueueAdapter; quorumVerifier?: QuorumVerifier } | { error: string } {
  const baseUrl = flagString(flags, "url") ?? env.DIRGHA_CONTROL_PLANE_URL?.trim();
  const token = flagString(flags, "token") ?? env.DIRGHA_CONTROL_PLANE_TOKEN?.trim() ?? env.DIRGHA_TOKEN?.trim();
  const workspaceId = flagString(flags, "workspace") ?? env.DIRGHA_WORKSPACE_ID?.trim();
  if (baseUrl) {
    if (!baseUrl || !token || !workspaceId) {
      return {
        error:
          "remote mode requires --url, --token and --workspace (or DIRGHA_CONTROL_PLANE_URL, DIRGHA_CONTROL_PLANE_TOKEN, DIRGHA_WORKSPACE_ID)",
      };
    }
    return {
      adapter: createHttpApprovalAdapter({ baseUrl, token, workspaceId, surface: "cli" }),
    };
  }

  // Local mode: a quorum verifier is only built when the caller supplied the
  // approver ring. Without it a quorum record stays pending (fail closed).
  const trusted = readJsonFlag(flags, "trusted-approvers", cwd);
  if (!trusted.ok) return { error: trusted.error };
  let quorumVerifier: QuorumVerifier | undefined;
  if (trusted.value !== undefined) {
    const approvers = parseTrustedApprovers(trusted.value);
    if ("error" in approvers) return { error: approvers.error };
    quorumVerifier = createS2QuorumVerifier({
      trustedApprovers: approvers,
      ...(flagString(flags, "requester-approver")
        ? { requesterApproverId: flagString(flags, "requester-approver")! }
        : {}),
    });
  }
  return {
    adapter: createLocalApprovalAdapter(
      createLocalApprovalStore(quorumVerifier ? { quorumVerifier } : {}),
      "cli",
    ),
    ...(quorumVerifier ? { quorumVerifier } : {}),
  };
}

function parseStepUp(raw: string | undefined): ApprovalStepUpProof | null | { error: string } {
  if (!raw) return null;
  const index = raw.indexOf(":");
  if (index <= 0 || index === raw.length - 1) {
    return { error: "--step-up must be <method>:<proof>" };
  }
  return { method: raw.slice(0, index).trim(), proof: raw.slice(index + 1) };
}

function printApprovalText(record: {
  id: string;
  status: string;
  kind: string;
  riskLevel: string;
  requester: { id: string; kind: string };
  action: { tool: string; action: string; target: string };
  resource: { summary: string };
  expiresAt: string;
  decision?: { outcome: string; decidedBy: string; decidedAt: string; reason: string | null } | null;
  quorum?: { m: number; n: number } | null;
  votes?: Array<{ outcome: string; decidedBy: string }>;
  cancelled?: { cancelledBy: string; cancelledAt: string; reason: string | null } | null;
}): void {
  stdout.write(`${record.id}  ${record.status.padEnd(9)}  ${record.kind}  ${record.riskLevel}\n`);
  stdout.write(`  requester: ${record.requester.kind}:${record.requester.id}\n`);
  stdout.write(`  action:    ${record.action.tool}/${record.action.action} ${record.action.target}\n`);
  stdout.write(`  summary:   ${record.resource.summary}\n`);
  stdout.write(`  expires:   ${record.expiresAt}\n`);
  if (record.quorum) {
    const approvers = new Set(
      (record.votes ?? []).filter((vote) => vote.outcome === "approve").map((vote) => vote.decidedBy),
    );
    stdout.write(`  quorum:    ${approvers.size}/${record.quorum.m} (n=${record.quorum.n})\n`);
  }
  if (record.decision) {
    stdout.write(
      `  decision:  ${record.decision.outcome} by ${record.decision.decidedBy} at ${record.decision.decidedAt}` +
        `${record.decision.reason ? ` — ${record.decision.reason}` : ""}\n`,
    );
  }
  if (record.cancelled) {
    stdout.write(
      `  cancelled: by ${record.cancelled.cancelledBy} at ${record.cancelled.cancelledAt}` +
        `${record.cancelled.reason ? ` — ${record.cancelled.reason}` : ""}\n`,
    );
  }
}

export const approvalsSubcommand: Subcommand = {
  name: "approvals",
  description: "One approval center: list, show, request, approve, deny, cancel, wait, verify",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const asJson = flags.json === true;
    const sub = positionals[0];
    if (!sub || sub === "help" || flags.help === true || flags.h === true) {
      stdout.write(usage());
      return 0;
    }

    if (sub === "step-up") {
      if (flagString(flags, "url") ?? process.env.DIRGHA_CONTROL_PLANE_URL?.trim()) {
        return fail(
          "step-up is enforced by the local approval store; remote step-up is managed by the control plane",
          asJson,
        );
      }
      if (flags.confirm !== true) {
        return fail(
          "step-up requires explicit confirmation: pass --confirm (the local CLI has no password to re-enter)",
          asJson,
        );
      }
      const forId = flagString(flags, "for");
      const operatorId =
        flagString(flags, "operator") ??
        flagString(flags, "decider") ??
        process.env.USER?.trim() ??
        "local-user";
      const method = flagString(flags, "method") ?? "local-confirm";
      const ttlRaw = flagString(flags, "ttl");
      const ttlSeconds = ttlRaw === undefined ? undefined : Number.parseInt(ttlRaw, 10);
      if (ttlSeconds !== undefined && (!Number.isInteger(ttlSeconds) || ttlSeconds < 1)) {
        return fail("--ttl must be a positive integer number of seconds", asJson);
      }
      try {
        const grant = await createLocalApprovalStore().stepUp({
          operatorId,
          method,
          ...(forId ? { scope: "action" as const, approvalId: forId } : { scope: "session" as const }),
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          confirmation: { source: "flag" as const },
        });
        if (asJson) writeJson({ ok: true, stepUp: grant });
        else {
          stdout.write(
            `step-up ${grant.grantId} recorded for ${grant.operatorId} ` +
              `(${grant.scope}, expires ${grant.expiresAt})\n`,
          );
        }
        return 0;
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error), asJson);
      }
    }

    const resolved = resolveAdapter(flags, ctx.cwd);
    if ("error" in resolved) return fail(resolved.error, asJson);
    const { adapter, quorumVerifier } = resolved;

    if (sub === "list") {
      const status = flagString(flags, "status");
      if (status && !(APPROVAL_STATUSES as readonly string[]).includes(status)) {
        return fail(`--status must be one of ${APPROVAL_STATUSES.join(", ")}`, asJson);
      }
      const kind = flagString(flags, "kind");
      if (kind && !(APPROVAL_KINDS as readonly string[]).includes(kind)) {
        return fail(`--kind must be one of ${APPROVAL_KINDS.join(", ")}`, asJson);
      }
      const records = await adapter.list({
        workspaceId: flagString(flags, "workspace"),
        status: status as ApprovalStatus | undefined,
        kind: kind as ApprovalKind | undefined,
        requesterId: flagString(flags, "requester"),
      });
      if (asJson) {
        writeJson({ ok: true, approvals: records });
      } else if (records.length === 0) {
        stdout.write("(no approvals)\n");
      } else {
        for (const record of records) {
          stdout.write(`${record.id}  ${record.status.padEnd(9)}  ${record.kind.padEnd(15)}  ${record.resource.summary}\n`);
        }
      }
      return 0;
    }

    if (sub === "show") {
      const id = positionals[1];
      if (!id) return fail("usage: dirgha approvals show <id> [--json]", asJson);
      const record = await adapter.get(id);
      if (!record) {
        if (asJson) writeJson({ ok: false, error: { code: "not_found", message: `Approval ${id} not found` } });
        else stderr.write(`error: approval ${id} not found\n`);
        return 1;
      }
      if (asJson) writeJson({ ok: true, approval: record });
      else printApprovalText(record);
      return 0;
    }

    if (sub === "request") {
      const kind = flagString(flags, "kind");
      const tool = flagString(flags, "tool");
      const action = flagString(flags, "action");
      const target = flagString(flags, "target");
      const summary = flagString(flags, "summary");
      if (!kind || !tool || !action || !target || !summary) {
        return fail("request requires --kind, --tool, --action, --target and --summary", asJson);
      }
      if (!(APPROVAL_KINDS as readonly string[]).includes(kind)) {
        return fail(`--kind must be one of ${APPROVAL_KINDS.join(", ")}`, asJson);
      }
      const risk = flagString(flags, "risk") ?? "medium";
      if (!(APPROVAL_RISK_LEVELS as readonly string[]).includes(risk)) {
        return fail(`--risk must be one of ${APPROVAL_RISK_LEVELS.join(", ")}`, asJson);
      }
      const requesterKindRaw = flagString(flags, "requester-kind") ?? "agent";
      if (!["agent", "avatar", "user", "module"].includes(requesterKindRaw)) {
        return fail("--requester-kind must be agent, avatar, user or module", asJson);
      }
      const requester: ApprovalRequester = {
        id: flagString(flags, "requester") ?? "cli-user",
        kind: requesterKindRaw as ApprovalRequesterKind,
      };
      const inputRaw = flagString(flags, "input");
      let input: unknown = null;
      if (inputRaw) {
        try {
          input = JSON.parse(inputRaw);
        } catch {
          return fail("--input must be valid JSON", asJson);
        }
      }
      const stepUpRaw = flagString(flags, "step-up");
      const ttlRaw = flagString(flags, "ttl");
      const ttlSeconds = ttlRaw === undefined ? undefined : Number.parseInt(ttlRaw, 10);
      if (ttlSeconds !== undefined && (!Number.isInteger(ttlSeconds) || ttlSeconds < 1)) {
        return fail("--ttl must be a positive integer number of seconds", asJson);
      }
      const quorumRaw = flagString(flags, "quorum");
      let quorum: ApprovalQuorumConfig | null = null;
      if (quorumRaw) {
        if (flagString(flags, "url") ?? process.env.DIRGHA_CONTROL_PLANE_URL?.trim()) {
          return fail(
            "--quorum is enforced by the local approval store; the control-plane queue does not enforce quorum yet",
            asJson,
          );
        }
        const parsed = parseQuorumSpec(quorumRaw);
        if (!parsed.ok) return fail(parsed.error, asJson);
        quorum = parsed.quorum;
      }
      try {
        const record = await adapter.request({
          workspaceId: flagString(flags, "workspace") ?? "local",
          kind: kind as ApprovalKind,
          requester,
          action: { tool, action, target, input },
          resource: {
            summary,
            diffRef: flagString(flags, "diff-ref") ?? null,
            contextRef: flagString(flags, "context-ref") ?? null,
          },
          riskLevel: risk as ApprovalRiskLevel,
          stepUp: stepUpRaw
            ? { required: true, methods: stepUpRaw.split(",").map((m) => m.trim()).filter(Boolean) }
            : false,
          ttlSeconds,
          ...(quorum ? { quorum } : {}),
        });
        if (asJson) writeJson({ ok: true, approval: record });
        else {
          stdout.write(`requested ${record.id} (${record.kind}, ${record.status}, expires ${record.expiresAt})\n`);
        }
        return 0;
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error), asJson);
      }
    }

    if (sub === "approve" || sub === "deny" || sub === "refuse") {
      const id = positionals[1];
      if (!id) return fail(`usage: dirgha approvals ${sub} <id> [--json]`, asJson);
      const decision = sub === "approve" ? "approve" : "deny";
      const stepUp = parseStepUp(flagString(flags, "step-up"));
      if (stepUp && "error" in stepUp) return fail(stepUp.error, asJson);
      const ticketRead = readJsonFlag(flags, "ticket", ctx.cwd);
      if (!ticketRead.ok) return fail(ticketRead.error, asJson);
      const ticket =
        ticketRead.value === undefined ? undefined : (ticketRead.value as S2ApprovalTicket);
      const decider = flagString(flags, "decider") ?? flagString(flags, "actor") ?? flagString(flags, "approver") ?? process.env.USER ?? "local-user";
      const idempotencyKey = flagString(flags, "idempotency-key") ?? `cli-${randomUUID()}`;
      const result = await adapter.decide(id, {
        decision,
        decidedBy: decider,
        reason: flagString(flags, "reason") ?? null,
        idempotencyKey,
        stepUp: stepUp && !("error" in stepUp) ? stepUp : null,
        ...(ticket !== undefined ? { ticket } : {}),
      });
      if (result.ok) {
        if (asJson) {
          writeJson({
            ok: true,
            idempotent: result.idempotent,
            ...(result.quorum ? { quorum: result.quorum } : {}),
            approval: result.record,
          });
        } else {
          const quorumNote = result.quorum
            ? ` (quorum ${result.quorum.met}/${result.quorum.required})`
            : "";
          stdout.write(
            `${result.idempotent ? "already " : ""}${result.record.status} ${result.record.id}${quorumNote}` +
              `${result.record.decision?.reason ? ` — ${result.record.decision.reason}` : ""}\n`,
          );
        }
        return 0;
      }
      if (asJson) {
        writeJson({ ok: false, code: result.code, message: result.message, approval: result.record });
      } else if (result.code === "not_found") {
        stderr.write(`error: ${result.message}\n`);
      } else {
        stderr.write(`error: ${result.message} (approval ${id} is ${result.record.status})\n`);
      }
      return 1;
    }

    if (sub === "cancel") {
      const id = positionals[1];
      if (!id) return fail("usage: dirgha approvals cancel <id> [--json]", asJson);
      const decider = flagString(flags, "decider") ?? flagString(flags, "actor") ?? process.env.USER ?? "local-user";
      const result = await adapter.cancel(id, {
        cancelledBy: decider,
        reason: flagString(flags, "reason") ?? null,
        idempotencyKey: flagString(flags, "idempotency-key") ?? `cli-cancel-${randomUUID()}`,
      });
      if (result.ok) {
        if (asJson) writeJson({ ok: true, idempotent: result.idempotent, approval: result.record });
        else stdout.write(`${result.idempotent ? "already " : ""}cancelled ${result.record.id}\n`);
        return 0;
      }
      if (asJson) writeJson({ ok: false, code: result.code, message: result.message, approval: result.record });
      else if (result.code === "not_found") stderr.write(`error: ${result.message}\n`);
      else stderr.write(`error: ${result.message} (approval ${id} is ${result.record.status})\n`);
      return 1;
    }

    if (sub === "wait") {
      const id = positionals[1];
      if (!id) return fail("usage: dirgha approvals wait <id> [--timeout=<ms>] [--poll=<ms>] [--json]", asJson);
      const timeoutRaw = flagString(flags, "timeout");
      const pollRaw = flagString(flags, "poll");
      const timeoutMs = timeoutRaw === undefined ? undefined : Number.parseInt(timeoutRaw, 10);
      const pollIntervalMs = pollRaw === undefined ? undefined : Number.parseInt(pollRaw, 10);
      if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 0)) {
        return fail("--timeout must be a non-negative integer number of milliseconds", asJson);
      }
      if (pollIntervalMs !== undefined && (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1)) {
        return fail("--poll must be a positive integer number of milliseconds", asJson);
      }
      const waiter = createDurableApprovalWaiter(adapter, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
        ...(quorumVerifier ? { verifyQuorum: quorumVerifier } : {}),
      });
      const result = await waiter.wait(id, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
      });
      if (asJson) {
        writeJson({
          ok: result.outcome === "approved",
          outcome: result.outcome,
          approvalId: result.approvalId,
          waitedMs: result.waitedMs,
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.quorum ? { quorum: result.quorum } : {}),
          approval: result.record,
        });
      } else {
        stdout.write(
          `${result.approvalId}  ${result.outcome}  after ${result.waitedMs}ms` +
            `${result.quorum ? `  (quorum ${result.quorum.met}/${result.quorum.required})` : ""}` +
            `${result.reason ? `  — ${result.reason}` : ""}\n`,
        );
      }
      // Only a trusted terminal approval exits 0; timeout/unverified/pending
      // outcomes are refusals the caller must not act on.
      return result.outcome === "approved" ? 0 : 1;
    }

    if (sub === "verify") {
      try {
        const result = await adapter.verify();
        if (asJson) writeJson({ ok: result.valid, ...result });
        else if (result.valid) {
          stdout.write(`approval log verified (${result.entries ?? "?"} entries)\n`);
        } else {
          stderr.write(`approval log INVALID: ${result.reason ?? "tamper detected"} at ${result.brokenAt ?? "unknown"}\n`);
        }
        return result.valid ? 0 : 1;
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error), asJson);
      }
    }

    return fail(`unknown approvals command "${sub}"\n${usage()}`, asJson);
  },
};
