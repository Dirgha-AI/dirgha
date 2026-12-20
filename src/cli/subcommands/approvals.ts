/**
 * `dirgha approvals` — one approval center for the CLI (UN4).
 *
 * Subcommands:
 *   list [--status=…] [--kind=…] [--workspace=…] [--requester=…] [--json]
 *   show <id> [--json]
 *   request --kind=… --tool=… --action=… --target=… --summary=… [--json]
 *   approve <id> [--reason=…] [--idempotency-key=…] [--step-up=<method>:<proof>] [--json]
 *   deny <id> …        (alias: refuse)
 *   cancel <id> [--reason=…] [--idempotency-key=…] [--json]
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
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  APPROVAL_KINDS,
  APPROVAL_RISK_LEVELS,
  APPROVAL_STATUSES,
  type ApprovalKind,
  type ApprovalRequester,
  type ApprovalRequesterKind,
  type ApprovalRiskLevel,
  type ApprovalStatus,
  type ApprovalStepUpProof,
} from "../../approvals/model.js";
import {
  createHttpApprovalAdapter,
  createLocalApprovalAdapter,
  type ApprovalQueueAdapter,
} from "../../approvals/adapters.js";
import { createLocalApprovalStore } from "../../approvals/store.js";

function usage(): string {
  return `usage: dirgha approvals <command> [options]

One approval center: list, inspect, request, decide, cancel and verify.

Commands:
  list [--status=<${APPROVAL_STATUSES.join("|")}>] [--kind=<kind>] [--workspace=<id>] [--requester=<id>] [--json]
  show <id> [--json]
  request --kind=<kind> --tool=<name> --action=<verb> --target=<target> --summary=<text>
          [--requester=<id>] [--requester-kind=agent|avatar|user|module] [--risk=low|medium|high|critical]
          [--ttl=<seconds>] [--step-up=<method,method>] [--diff-ref=<ref>] [--context-ref=<ref>]
          [--input=<json>] [--workspace=<id>] [--json]
  approve <id> [--reason=<text>] [--decider=<id>] [--idempotency-key=<key>]
          [--step-up=<method>:<proof>] [--json]
  deny <id> [--reason=<text>] [--decider=<id>] [--idempotency-key=<key>] [--json]
  cancel <id> [--reason=<text>] [--decider=<id>] [--idempotency-key=<key>] [--json]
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

function resolveAdapter(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv = process.env,
): ApprovalQueueAdapter | { error: string } {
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
    return createHttpApprovalAdapter({ baseUrl, token, workspaceId, surface: "cli" });
  }
  return createLocalApprovalAdapter(createLocalApprovalStore(), "cli");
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
  cancelled?: { cancelledBy: string; cancelledAt: string; reason: string | null } | null;
}): void {
  stdout.write(`${record.id}  ${record.status.padEnd(9)}  ${record.kind}  ${record.riskLevel}\n`);
  stdout.write(`  requester: ${record.requester.kind}:${record.requester.id}\n`);
  stdout.write(`  action:    ${record.action.tool}/${record.action.action} ${record.action.target}\n`);
  stdout.write(`  summary:   ${record.resource.summary}\n`);
  stdout.write(`  expires:   ${record.expiresAt}\n`);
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
  description: "One approval center: list, show, request, approve, deny, cancel, verify",
  async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const asJson = flags.json === true;
    const sub = positionals[0];
    if (!sub || sub === "help" || flags.help === true || flags.h === true) {
      stdout.write(usage());
      return 0;
    }

    const adapterOrError = resolveAdapter(flags);
    if ("error" in adapterOrError) return fail(adapterOrError.error, asJson);
    const adapter = adapterOrError;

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
      const decider = flagString(flags, "decider") ?? flagString(flags, "actor") ?? flagString(flags, "approver") ?? process.env.USER ?? "local-user";
      const idempotencyKey = flagString(flags, "idempotency-key") ?? `cli-${randomUUID()}`;
      const result = await adapter.decide(id, {
        decision,
        decidedBy: decider,
        reason: flagString(flags, "reason") ?? null,
        idempotencyKey,
        stepUp: stepUp && !("error" in stepUp) ? stepUp : null,
      });
      if (result.ok) {
        if (asJson) {
          writeJson({ ok: true, idempotent: result.idempotent, approval: result.record });
        } else {
          stdout.write(
            `${result.idempotent ? "already " : ""}${result.record.status} ${result.record.id}` +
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
