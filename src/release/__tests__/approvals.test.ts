/**
 * AV12 approval-gated release actions, git/command allowlist and audit tests.
 */

import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../../safety/audit-log.js";
import {
  createS2ApprovalToken,
  type S2ApprovalTicket,
} from "../../safety/lokahi-conformance.js";
import {
  appendReleaseApproval,
  checkGitAllowlist,
  checkReleaseActionAllowlist,
  checkReleaseCommandAllowlist,
  classifyGitCommand,
  classifyReleaseCommand,
  createReleaseApprovalRecord,
  executeReleaseStep,
  planRelease,
  readReleaseApprovals,
  releaseActionInput,
  releaseActionToolName,
  verifyReleaseApproval,
} from "../index.js";
import { seedStandardRepo, type FixtureRepo } from "./fixture.js";

const cleanup: Array<FixtureRepo | string> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const entry = cleanup.pop();
    if (!entry) continue;
    const path = typeof entry === "string" ? entry : entry.path;
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

describe("release approvals and gated execution (AV12)", () => {
  it("blocks gated steps without approval, allows an approved dry-run, and never tags", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const auditDir = await tempDir("dirgha-release-audit-");
    const audit = createAuditLog({ directory: auditDir });
    const plan = planRelease({ repoPath: fixture.path });
    const now = new Date();

    const blocked = await executeReleaseStep({
      plan,
      stepId: "tag",
      approvals: [],
      audit,
      now,
    });
    expect(blocked).toMatchObject({
      status: "blocked",
      allowed: false,
      executed: false,
      dryRun: true,
      stepId: "tag",
      action: "tag",
      target: "v2.0.0",
      reason: "approval_required",
    });
    expect(fixture.tags()).toEqual(["v1.2.0"]);

    const record = createReleaseApprovalRecord({
      action: "tag",
      target: "v2.0.0",
      version: "2.0.0",
      repoPath: fixture.path,
      approvedBy: "human@example.invalid",
      now,
    });
    await appendReleaseApproval(fixture.path, record);
    const stored = await readReleaseApprovals(fixture.path);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).toBe(record.id);

    const approved = await executeReleaseStep({
      plan,
      stepId: "tag",
      approvals: stored,
      audit,
      now,
    });
    expect(approved).toMatchObject({
      status: "approved_dry_run",
      allowed: true,
      executed: false,
      dryRun: true,
      approvalId: record.id,
      reason: "approved",
    });
    expect(approved.command).toContain("git tag -a v2.0.0");
    // Approved gated steps are still dry-run: no tag is created.
    expect(fixture.tags()).toEqual(["v1.2.0"]);

    const auto = await executeReleaseStep({ plan, stepId: "run-tests", approvals: [], audit, now });
    expect(auto).toMatchObject({ status: "automatic", allowed: true, executed: false, dryRun: true });

    const entries = await audit.read();
    expect(entries.length).toBe(3);
    expect(entries.map((entry) => entry.kind)).toEqual(["release", "release", "release"]);
    expect(entries[0]?.payload).toMatchObject({ event: "release.step", status: "blocked" });
    expect(entries[1]?.payload).toMatchObject({
      event: "release.step",
      status: "approved_dry_run",
      approvalId: record.id,
    });
    expect((await audit.verify()).valid).toBe(true);
  });

  it("rejects missing, mismatched, expired, tampered and self-signed-ticket approvals", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const plan = planRelease({ repoPath: fixture.path });
    const expected = {
      action: "tag" as const,
      target: "v2.0.0",
      version: "2.0.0",
      repoPath: fixture.path,
    };
    const issued = new Date("2026-12-19T12:00:00Z");

    expect(verifyReleaseApproval(undefined, expected)).toMatchObject({
      approved: false,
      reason: "approval_missing",
    });

    const valid = createReleaseApprovalRecord({
      action: "tag",
      target: "v2.0.0",
      version: "2.0.0",
      repoPath: fixture.path,
      approvedBy: "human@example.invalid",
      ttlSeconds: 60,
      now: issued,
    });
    expect(verifyReleaseApproval(valid, expected, { now: issued }).approved).toBe(true);

    const mismatched = verifyReleaseApproval(
      valid,
      { ...expected, target: "v9.9.9" },
      { now: issued },
    );
    expect(mismatched).toMatchObject({ approved: false, reason: "approval_target_mismatch" });

    const tampered = { ...valid, actionDigest: "0".repeat(64) };
    expect(verifyReleaseApproval(tampered, expected, { now: issued })).toMatchObject({
      approved: false,
      reason: "approval_digest_mismatch",
    });

    const expired = verifyReleaseApproval(valid, expected, {
      now: new Date(issued.getTime() + 61_000),
    });
    expect(expired).toMatchObject({ approved: false, reason: "approval_expired_silence_refusal" });

    const result = await executeReleaseStep({
      plan,
      stepId: "tag",
      approvals: [tampered],
      now: issued,
    });
    expect(result).toMatchObject({
      status: "blocked",
      allowed: false,
      reason: "approval_digest_mismatch",
    });

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const ticket = createS2ApprovalToken({
      tool: releaseActionToolName("tag"),
      input: releaseActionInput(expected),
      approverId: "human-approver",
      approverPrivateKeyPem: privatePem,
      ttlSeconds: 120,
      now: issued,
    });
    const signed = createReleaseApprovalRecord({
      action: "tag",
      target: "v2.0.0",
      version: "2.0.0",
      repoPath: fixture.path,
      approvedBy: "human-approver",
      ttlSeconds: 120,
      now: issued,
      ticket,
    });
    expect(
      verifyReleaseApproval(signed, expected, {
        now: issued,
        trustedApproverPublicKeysPem: [publicPem],
      }),
    ).toMatchObject({ approved: true, approver: "human-approver" });
    expect(
      verifyReleaseApproval(signed, expected, {
        now: issued,
        trustedApproverPublicKeysPem: [],
      }),
    ).toMatchObject({ approved: false, reason: "no_trusted_approvers_configured" });
    const badTicket: S2ApprovalTicket = {
      ...ticket,
      signature: "ed25519:AAAA",
    };
    expect(
      verifyReleaseApproval(
        { ...signed, ticket: badTicket },
        expected,
        { now: issued, trustedApproverPublicKeysPem: [publicPem] },
      ).approved,
    ).toBe(false);
  });

  it("enforces a closed git/command allowlist that rejects tag/push/publish/deploy without approval", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const plan = planRelease({ repoPath: fixture.path });
    const now = new Date();
    const version = plan.version.next;
    const base = {
      repoPath: fixture.path,
      version,
      now,
    };

    expect(classifyGitCommand(["status"])).toMatchObject({ allowed: true, gated: false });
    expect(classifyGitCommand(["tag", "-l"])).toMatchObject({ allowed: true, gated: false });
    expect(classifyGitCommand(["branch", "-D", "x"])).toMatchObject({
      allowed: false,
      gated: false,
      reason: "git_branch_mutation_not_allowlisted",
    });
    expect(classifyGitCommand(["reset", "--hard"])).toMatchObject({
      allowed: false,
      gated: false,
    });
    expect(classifyGitCommand(["tag", "-a", "v2.0.0", "-m", "release v2.0.0"])).toMatchObject({
      gated: true,
      action: "tag",
      target: "v2.0.0",
    });
    expect(classifyGitCommand(["push", "origin", "v2.0.0"])).toMatchObject({
      gated: true,
      action: "push",
      target: "origin v2.0.0",
    });

    expect(
      checkGitAllowlist(["tag", "-a", "v2.0.0", "-m", "release v2.0.0"], {
        ...base,
        approvals: [],
      }),
    ).toMatchObject({ allowed: false, gated: true, reason: "approval_required" });

    const tagApproval = createReleaseApprovalRecord({
      action: "tag",
      target: "v2.0.0",
      version,
      repoPath: fixture.path,
      approvedBy: "human@example.invalid",
      now,
    });
    const pushApproval = createReleaseApprovalRecord({
      action: "push",
      target: "origin v2.0.0",
      version,
      repoPath: fixture.path,
      approvedBy: "human@example.invalid",
      now,
    });
    const publishApproval = createReleaseApprovalRecord({
      action: "publish",
      target: "@fixture/app@2.0.0",
      version,
      repoPath: fixture.path,
      approvedBy: "human@example.invalid",
      now,
    });
    const deployApproval = createReleaseApprovalRecord({
      action: "deploy",
      target: "production",
      version,
      repoPath: fixture.path,
      approvedBy: "human@example.invalid",
      now,
    });

    expect(
      checkGitAllowlist(["tag", "-a", "v2.0.0", "-m", "release v2.0.0"], {
        ...base,
        approvals: [tagApproval],
      }),
    ).toMatchObject({ allowed: true, gated: true, reason: "approval_verified" });

    expect(
      checkGitAllowlist(["push", "origin", "v2.0.0"], {
        ...base,
        approvals: [tagApproval],
      }),
    ).toMatchObject({ allowed: false, gated: true, reason: "approval_target_mismatch" });

    expect(
      checkGitAllowlist(["push", "origin", "v2.0.0"], {
        ...base,
        approvals: [pushApproval],
      }),
    ).toMatchObject({ allowed: true, gated: true, reason: "approval_verified" });

    expect(classifyReleaseCommand(["npm", "publish"])).toMatchObject({
      gated: true,
      action: "publish",
    });
    expect(
      checkReleaseCommandAllowlist(["npm", "publish"], {
        ...base,
        target: "@fixture/app@2.0.0",
        approvals: [],
      }),
    ).toMatchObject({ allowed: false, gated: true, reason: "approval_required" });
    expect(
      checkReleaseCommandAllowlist(["npm", "publish"], {
        ...base,
        target: "@fixture/app@2.0.0",
        approvals: [publishApproval],
      }),
    ).toMatchObject({ allowed: true, gated: true, reason: "approval_verified" });

    expect(classifyReleaseCommand(["kubectl", "apply", "-f", "deploy.yml"])).toMatchObject({
      gated: true,
      action: "deploy",
    });
    expect(
      checkReleaseCommandAllowlist(["kubectl", "apply", "-f", "deploy.yml"], {
        ...base,
        target: "production",
        approvals: [],
      }),
    ).toMatchObject({ allowed: false, gated: true, reason: "approval_required" });
    expect(
      checkReleaseCommandAllowlist(["kubectl", "apply", "-f", "deploy.yml"], {
        ...base,
        target: "production",
        approvals: [deployApproval],
      }),
    ).toMatchObject({ allowed: true, gated: true, reason: "approval_verified" });

    expect(checkReleaseCommandAllowlist(["rm", "-rf", "/"], { ...base, approvals: [] })).toMatchObject({
      allowed: false,
      gated: false,
    });

    expect(
      checkReleaseActionAllowlist({
        action: "deploy",
        target: "production",
        repoPath: fixture.path,
        version,
        approvals: [deployApproval],
        now,
      }),
    ).toMatchObject({ allowed: true, gated: true, reason: "approval_verified" });
  });

  it("reads a single approval record file without touching the repo store", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const record = createReleaseApprovalRecord({
      action: "tag",
      target: "v2.0.0",
      version: "2.0.0",
      repoPath: fixture.path,
      approvedBy: "human@example.invalid",
    });
    const dir = await tempDir("dirgha-release-approval-file-");
    const { writeSingleApprovalFile, loadReleaseApprovalsFromFile } = await import("../index.js");
    const file = join(dir, "approval.json");
    await writeSingleApprovalFile(file, record);
    const loaded = await loadReleaseApprovalsFromFile(file);
    expect(loaded).toEqual([record]);
    await expect(readFile(file, "utf8")).resolves.toContain("dirgha.release-approval/1");
  });
});
