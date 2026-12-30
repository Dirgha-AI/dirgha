import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTION_SCHEMA,
  ActionInputError,
  buildFromIssueArgs,
  runAction,
  validateActionInputs,
} from "../ci/issue-to-pr-action.mjs";

function baseEnv(overrides = {}) {
  return {
    INPUT_ISSUE_NUMBER: "42",
    INPUT_REPO: "Dirgha-AI/dirgha",
    INPUT_BASE: "main",
    INPUT_DRY_RUN: "true",
    INPUT_DELIVERY_ID: "delivery-1",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_WORKSPACE: mkdtempSync(join(tmpdir(), "dirgha-action-")),
    ...overrides,
  };
}

test("validates a clean dry-run input set", () => {
  const input = validateActionInputs(baseEnv());
  assert.equal(input.issueNumber, 42);
  assert.equal(input.repo, "Dirgha-AI/dirgha");
  assert.equal(input.base, "main");
  assert.equal(input.dryRun, true);
  assert.deepEqual(buildFromIssueArgs(input), ["pr", "from-issue", "42", "--base", "main"]);
  assert.deepEqual(
    buildFromIssueArgs({ ...input, dryRun: false }),
    ["pr", "from-issue", "42", "--base", "main", "--apply"],
  );
});

test("rejects malicious title/body, bad ids and malformed repo/issue", () => {
  assert.throws(
    () => validateActionInputs(baseEnv({ INPUT_ISSUE_TITLE: "ok\u0000evil" })),
    ActionInputError,
  );
  assert.throws(
    () => validateActionInputs(baseEnv({ INPUT_ISSUE_BODY: "x".repeat(70_000) })),
    /exceeds/,
  );
  assert.throws(() => validateActionInputs(baseEnv({ INPUT_ISSUE_NUMBER: "0" })), /positive integer/);
  assert.throws(() => validateActionInputs(baseEnv({ INPUT_ISSUE_NUMBER: "42 --evil" })), /positive integer/);
  assert.throws(() => validateActionInputs(baseEnv({ INPUT_REPO: "not a repo" })), /owner\/name/);
  assert.throws(() => validateActionInputs(baseEnv({ INPUT_BASE: "--upload-pack=x" })), /safe branch/);
  assert.throws(
    () => validateActionInputs(baseEnv({ INPUT_DELIVERY_ID: "bad delivery id!" })),
    /delivery-id/,
  );
});

test("refuses fork PRs, closed issues, missing auth and base/head mismatch", () => {
  assert.throws(
    () =>
      validateActionInputs(
        baseEnv({
          GITHUB_EVENT_NAME: "pull_request",
          INPUT_HEAD_REPO: "attacker/dirgha",
          INPUT_BASE_REPO: "Dirgha-AI/dirgha",
        }),
      ),
    /fork pull requests/,
  );
  assert.throws(
    () => validateActionInputs(baseEnv({ INPUT_ISSUE_STATE: "closed" })),
    /closed or stale/,
  );
  assert.throws(
    () => validateActionInputs(baseEnv({ INPUT_DRY_RUN: "false", GITHUB_TOKEN: "" })),
    /GITHUB_TOKEN is required/,
  );
  assert.doesNotThrow(() =>
    validateActionInputs(baseEnv({ INPUT_DRY_RUN: "false", GITHUB_TOKEN: "redacted" })),
  );
  assert.throws(
    () => validateActionInputs(baseEnv({ INPUT_BASE: "release", INPUT_BASE_HEAD: "main" })),
    /base\/head mismatch/,
  );
});

test("dry-run writes a receipt, records the delivery and never applies", () => {
  const env = baseEnv({ INPUT_ISSUE_TITLE: "Fix the parser", INPUT_ISSUE_BODY: "Steps..." });
  const receipt = runAction(env, []);
  assert.equal(receipt.schema, ACTION_SCHEMA);
  assert.equal(receipt.status, "dry-run");
  assert.equal(receipt.dryRun, true);
  assert.equal(receipt.deliveryId, "delivery-1");
  assert.deepEqual(receipt.command, ["dirgha", "pr", "from-issue", "42", "--base", "main"]);
  assert.match(receipt.issueBodyDigest, /^[0-9a-f]{64}$/);
  const written = JSON.parse(
    readFileSync(join(env.GITHUB_WORKSPACE, "dirgha-action-receipt.json"), "utf8"),
  );
  assert.deepEqual(written, receipt);
  assert.ok(existsSync(join(env.GITHUB_WORKSPACE, ".dirgha-action", "deliveries.json")));
});

test("a repeated delivery is skipped idempotently", () => {
  const env = baseEnv();
  const first = runAction(env, []);
  assert.equal(first.status, "dry-run");
  const second = runAction(env, ["--receipt", join(env.GITHUB_WORKSPACE, "second.json")]);
  assert.equal(second.status, "skipped");
  assert.equal(second.skipped, "duplicate-delivery");
  const written = JSON.parse(
    readFileSync(join(env.GITHUB_WORKSPACE, "second.json"), "utf8"),
  );
  assert.equal(written.status, "skipped");
});
