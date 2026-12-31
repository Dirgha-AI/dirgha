/**
 * Workflow MCP tools: local work-item CRUD, signed decision receipts,
 * offline receipt verification and the read-only merge gate. Every tool is
 * driven in-process with a temp cwd; gh is a fake runner and nothing touches
 * the network.
 */

import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CommandRunner } from "../../git/runner.js";
import { signReceipt } from "../../receipts/index.js";
import type { ReviewArtifact } from "../../pr/types.js";
import type { McpServerTool } from "../server.js";
import { createWorkflowMcpTools } from "../workflow-tools.js";

const FIXED_NOW = () => new Date("2026-12-30T12:00:00.000Z");

async function callTool(
  tools: McpServerTool[],
  name: string,
  args: unknown,
): Promise<{ isError: boolean; json: any }> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  const result = await tool.handler(args);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, json: JSON.parse(text) };
}

function seedItem(overrides: Record<string, unknown> & { externalId: string }) {
  return {
    source: "local",
    id: `local:${overrides.externalId}`,
    title: `Item ${overrides.externalId}`,
    description: "",
    status: "planned",
    labels: [],
    acceptance: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

const HEAD = "b".repeat(40);
const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  "-const x = 1;",
  "+const x = 2;",
  " export { x };",
  "",
].join("\n");

const ARTIFACT: ReviewArtifact = {
  version: 1,
  base: "main",
  head: "feat/x",
  diffSha256: createHash("sha256").update(DIFF).digest("hex"),
  files: [{ path: "src/a.ts", hunks: 1, additions: 1, deletions: 1 }],
  steps: [],
  findings: [],
  summary: {
    files: 1,
    hunks: 1,
    findings: 0,
    bySeverity: { info: 0, low: 0, medium: 0, high: 0, critical: 0 },
    byCategory: {
      correctness: 0,
      security: 0,
      performance: 0,
      style: 0,
      docs: 0,
      tests: 0,
      other: 0,
    },
  },
};

function prView(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    number: 500,
    title: "Fix parser",
    author: { login: "dirgha-agent" },
    baseRefName: "main",
    headRefOid: HEAD,
    mergeable: "MERGEABLE",
    isDraft: false,
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviews: [{ author: { login: "salik" }, state: "APPROVED", commit: { oid: HEAD } }],
    files: [{ path: "CHANGELOG.md" }, { path: "src/a.ts" }],
    ...overrides,
  });
}

function mergeRunner(calls: string[][]): CommandRunner {
  return async (command, args) => {
    calls.push([command, ...args]);
    if (command === "gh" && args[0] === "pr" && args[1] === "view") {
      return { exitCode: 0, stdout: prView(), stderr: "" };
    }
    if (command === "gh" && args[0] === "pr" && args[1] === "diff") {
      return { exitCode: 0, stdout: DIFF, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

describe("workflow MCP tools", () => {
  let dir: string;
  let tools: McpServerTool[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-workflow-"));
    await mkdir(join(dir, ".dirgha", "work"), { recursive: true });
    await writeFile(
      join(dir, ".dirgha", "work", "items.json"),
      JSON.stringify(
        {
          version: 1,
          items: [
            seedItem({
              externalId: "local-1",
              title: "Fix parser edge case",
              status: "in_progress",
              priority: 2,
              labels: ["bug"],
              assignee: "salik",
              project: "Parser",
              comments: [
                { at: "2026-12-02T00:00:00.000Z", author: "salik", body: "Looks reproducible." },
              ],
              relations: [{ type: "blocks", item: "local:local-2" }],
            }),
            seedItem({
              externalId: "local-2",
              title: "Add regression test",
              status: "planned",
              priority: 3,
              labels: ["tests"],
              assignee: "dirgha",
              project: "Parser",
            }),
            seedItem({
              externalId: "local-3",
              title: "Update docs",
              status: "backlog",
              priority: 4,
              labels: ["docs"],
              assignee: "salik",
              project: "Docs",
            }),
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    tools = createWorkflowMcpTools({ cwd: dir, now: FIXED_NOW, actor: "dirgha" });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("exposes the eight workflow tools with dirgha_ names", () => {
    expect(tools.map((tool) => tool.name)).toEqual([
      "dirgha_work_list",
      "dirgha_work_show",
      "dirgha_work_new",
      "dirgha_work_update",
      "dirgha_work_comment",
      "dirgha_work_decide",
      "dirgha_receipt_verify",
      "dirgha_merge_check",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(typeof tool.description).toBe("string");
    }
  });

  it("dirgha_work_list lists and filters local work items", async () => {
    const all = await callTool(tools, "dirgha_work_list", {});
    expect(all.isError).toBe(false);
    expect(all.json.count).toBe(3);
    expect(all.json.items.map((item: any) => item.externalId)).toEqual([
      "local-1",
      "local-2",
      "local-3",
    ]);

    const filtered = await callTool(tools, "dirgha_work_list", {
      status: "planned",
      label: "tests",
      assignee: "dirgha",
      project: "Parser",
      limit: 1,
    });
    expect(filtered.isError).toBe(false);
    expect(filtered.json.count).toBe(1);
    expect(filtered.json.items[0].externalId).toBe("local-2");

    const limited = await callTool(tools, "dirgha_work_list", { limit: 2 });
    expect(limited.json.count).toBe(2);

    const invalidStatus = await callTool(tools, "dirgha_work_list", { status: "bogus" });
    expect(invalidStatus.isError).toBe(true);
    expect(invalidStatus.json.error).toMatch(/status/);

    const invalidLimit = await callTool(tools, "dirgha_work_list", { limit: "many" });
    expect(invalidLimit.isError).toBe(true);
    expect(invalidLimit.json.error).toMatch(/limit/);
  });

  it("dirgha_work_show returns comments and relations and fails closed", async () => {
    const shown = await callTool(tools, "dirgha_work_show", { id: "local-1" });
    expect(shown.isError).toBe(false);
    expect(shown.json.item.title).toBe("Fix parser edge case");
    expect(shown.json.comments).toHaveLength(1);
    expect(shown.json.comments[0].body).toBe("Looks reproducible.");
    expect(shown.json.relations).toEqual([{ type: "blocks", item: "local:local-2" }]);

    const missing = await callTool(tools, "dirgha_work_show", { id: "local-404" });
    expect(missing.isError).toBe(true);
    expect(missing.json.error).toMatch(/not found/i);

    const invalid = await callTool(tools, "dirgha_work_show", {});
    expect(invalid.isError).toBe(true);
    expect(invalid.json.error).toMatch(/id/);
  });

  it("dirgha_work_new creates a local work item and validates args", async () => {
    const created = await callTool(tools, "dirgha_work_new", {
      title: "Ship workflow tools",
      description: "Expose work tools over MCP",
      priority: 2,
      labels: ["mcp", "work"],
    });
    expect(created.isError).toBe(false);
    expect(created.json.item).toMatchObject({
      id: "local:local-4",
      externalId: "local-4",
      title: "Ship workflow tools",
      description: "Expose work tools over MCP",
      priority: 2,
      labels: ["mcp", "work"],
      status: "planned",
    });

    const missingTitle = await callTool(tools, "dirgha_work_new", { description: "no title" });
    expect(missingTitle.isError).toBe(true);
    expect(missingTitle.json.error).toMatch(/title/);

    const badPriority = await callTool(tools, "dirgha_work_new", {
      title: "Bad priority",
      priority: 9,
    });
    expect(badPriority.isError).toBe(true);
    expect(badPriority.json.error).toMatch(/priority/);
  });

  it("dirgha_work_update changes fields and appends an optional comment", async () => {
    const updated = await callTool(tools, "dirgha_work_update", {
      id: "local-2",
      status: "in_review",
      priority: 1,
      assignee: "salik",
      labels: ["tests", "ready"],
      comment: "Ready for review.",
    });
    expect(updated.isError).toBe(false);
    expect(updated.json.item).toMatchObject({
      status: "in_review",
      priority: 1,
      assignee: "salik",
      labels: ["tests", "ready"],
    });
    expect(updated.json.item.comments).toEqual([
      { at: "2026-12-30T12:00:00.000Z", author: "dirgha", body: "Ready for review." },
    ]);

    const noFields = await callTool(tools, "dirgha_work_update", { id: "local-2" });
    expect(noFields.isError).toBe(true);
    expect(noFields.json.error).toMatch(/At least one/);

    const badStatus = await callTool(tools, "dirgha_work_update", {
      id: "local-2",
      status: "shipped",
    });
    expect(badStatus.isError).toBe(true);

    const blankComment = await callTool(tools, "dirgha_work_update", {
      id: "local-2",
      comment: "   ",
    });
    expect(blankComment.isError).toBe(true);
  });

  it("dirgha_work_comment appends a comment", async () => {
    const commented = await callTool(tools, "dirgha_work_comment", {
      id: "local-3",
      comment: "Docs updated.",
    });
    expect(commented.isError).toBe(false);
    expect(commented.json.item.comments).toEqual([
      { at: "2026-12-30T12:00:00.000Z", author: "dirgha", body: "Docs updated." },
    ]);

    const invalid = await callTool(tools, "dirgha_work_comment", {
      id: "local-3",
      comment: "",
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.json.error).toMatch(/comment/);
  });

  it("dirgha_work_decide records a signed receipt with the workspace audit key and verifies offline", async () => {
    const decided = await callTool(tools, "dirgha_work_decide", {
      item: "local-1",
      decision: "allow",
      reason_code: "triage.accept",
      rationale: "Clear reproduction.",
    });
    expect(decided.isError).toBe(false);
    expect(decided.json.key_source).toBe("workspace-audit");
    expect(decided.json.receipt).toMatchObject({
      schema: "dirgha.decision-receipt/1",
      decision: "ALLOW",
      reasonCode: "triage.accept",
    });
    expect(decided.json.receipt.signature).toMatchObject({ alg: "Ed25519" });
    expect(decided.json.summary).toMatchObject({
      workItemId: "local:local-1",
      decision: "ALLOW",
      reasonCode: "triage.accept",
      rationale: "Clear reproduction.",
      actor: "dirgha",
    });

    const receiptPath = join(dir, "decision-receipt.json");
    await writeFile(receiptPath, JSON.stringify(decided.json.receipt), "utf8");
    const verified = await callTool(tools, "dirgha_receipt_verify", {
      path: "decision-receipt.json",
    });
    expect(verified.isError).toBe(false);
    expect(verified.json).toMatchObject({ ok: true, state: "verified" });

    const tampered = { ...decided.json.receipt, reasonCode: "triage.reject" };
    await writeFile(receiptPath, JSON.stringify(tampered), "utf8");
    const rejected = await callTool(tools, "dirgha_receipt_verify", {
      path: "decision-receipt.json",
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.json).toMatchObject({ ok: false, state: "failed" });

    const invalidDecision = await callTool(tools, "dirgha_work_decide", {
      item: "local-1",
      decision: "maybe",
      reason_code: "triage.accept",
    });
    expect(invalidDecision.isError).toBe(true);
    expect(invalidDecision.json.error).toMatch(/decision/);

    const duplicate = await callTool(tools, "dirgha_work_decide", {
      item: "local-1",
      decision: "allow",
      reason_code: "triage.accept",
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.json.error).toMatch(/already exists/);

    const missingItem = await callTool(tools, "dirgha_work_decide", {
      item: "local-404",
      decision: "allow",
      reason_code: "triage.accept",
    });
    expect(missingItem.isError).toBe(true);
  });

  it("dirgha_receipt_verify verifies a canonical receipt against a pinned public key", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const receipt = signReceipt({ action: "test" }, privateKey, {
      keyId: "test-key",
      kind: "decision",
    });
    await writeFile(join(dir, "receipt.json"), JSON.stringify(receipt), "utf8");
    await writeFile(
      join(dir, "public.pem"),
      publicKey.export({ type: "spki", format: "pem" }).toString(),
      "utf8",
    );

    const verified = await callTool(tools, "dirgha_receipt_verify", {
      path: "receipt.json",
      public_key: "public.pem",
    });
    expect(verified.isError).toBe(false);
    expect(verified.json).toMatchObject({ ok: true, state: "verified", format: "canonical" });

    const other = generateKeyPairSync("ed25519");
    await writeFile(
      join(dir, "other.pem"),
      other.publicKey.export({ type: "spki", format: "pem" }).toString(),
      "utf8",
    );
    const wrongKey = await callTool(tools, "dirgha_receipt_verify", {
      path: "receipt.json",
      public_key: "other.pem",
    });
    expect(wrongKey.isError).toBe(true);
    expect(wrongKey.json.ok).toBe(false);

    const missingFile = await callTool(tools, "dirgha_receipt_verify", { path: "nope.json" });
    expect(missingFile.isError).toBe(true);
    expect(missingFile.json.error).toMatch(/Could not read receipt file/);

    const missingArg = await callTool(tools, "dirgha_receipt_verify", {});
    expect(missingArg.isError).toBe(true);
    expect(missingArg.json.error).toMatch(/path/);
  });

  it("dirgha_merge_check evaluates the gate read-only and never merges", async () => {
    const calls: string[][] = [];
    const mergeTools = createWorkflowMcpTools({ cwd: dir, runner: mergeRunner(calls) });
    await writeFile(join(dir, "artifact.json"), JSON.stringify(ARTIFACT), "utf8");

    const result = await callTool(mergeTools, "dirgha_merge_check", {
      pr: 500,
      repo: "Dirgha-AI/dirgha",
      reviewer: "reviewer-1",
      model: "model-x",
      risk: "medium",
      policy: "allow",
      review: "artifact.json",
    });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({
      dry_run: true,
      merged: false,
      repo: "Dirgha-AI/dirgha",
      pr: 500,
      head_sha: HEAD,
      verdict: "allow",
      required_approvals: 1,
    });
    expect(result.json.gates).toHaveLength(11);
    expect(result.json.gates).toContainEqual(
      expect.objectContaining({ id: "no_outstanding_change_requests", status: "pass" }),
    );
    expect(calls.some((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "merge")).toBe(
      false,
    );
    expect(calls.every((call) => call[0] === "gh" && (call[1] === "pr" || call[1] === "repo"))).toBe(
      true,
    );
  });

  it("dirgha_merge_check reports a refusal verdict when the gate fails", async () => {
    const calls: string[][] = [];
    const mergeTools = createWorkflowMcpTools({ cwd: dir, runner: mergeRunner(calls) });
    const result = await callTool(mergeTools, "dirgha_merge_check", {
      pr: 500,
      repo: "Dirgha-AI/dirgha",
    });
    expect(result.isError).toBe(false);
    expect(result.json.verdict).toBe("refuse");
    const reasons = (result.json.reasons as string[]).join("\n");
    expect(reasons).toMatch(/independent_review/);
    expect(reasons).toMatch(/no review artifact supplied/);
    expect(calls.some((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "merge")).toBe(
      false,
    );
  });

  it("dirgha_merge_check refuses apply before touching gh and validates args", async () => {
    const calls: string[][] = [];
    const mergeTools = createWorkflowMcpTools({ cwd: dir, runner: mergeRunner(calls) });

    const refused = await callTool(mergeTools, "dirgha_merge_check", { pr: 500, apply: true });
    expect(refused.isError).toBe(true);
    expect(refused.json.error).toMatch(/read-only and never merges/);
    expect(calls).toHaveLength(0);

    const badPr = await callTool(mergeTools, "dirgha_merge_check", { pr: "500" });
    expect(badPr.isError).toBe(true);
    expect(badPr.json.error).toMatch(/pr/);

    const badRisk = await callTool(mergeTools, "dirgha_merge_check", { pr: 500, risk: "extreme" });
    expect(badRisk.isError).toBe(true);
    expect(badRisk.json.error).toMatch(/risk/);

    const badPolicy = await callTool(mergeTools, "dirgha_merge_check", { pr: 500, policy: "maybe" });
    expect(badPolicy.isError).toBe(true);
    expect(badPolicy.json.error).toMatch(/policy/);
    expect(calls).toHaveLength(0);
  });

  it("dirgha_merge_check fails closed when gh fails", async () => {
    const runner: CommandRunner = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "not logged in",
    });
    const mergeTools = createWorkflowMcpTools({ cwd: dir, runner });
    const result = await callTool(mergeTools, "dirgha_merge_check", {
      pr: 500,
      repo: "Dirgha-AI/dirgha",
    });
    expect(result.isError).toBe(true);
    expect(result.json.error).toMatch(/gh pr view failed/);
  });
});
