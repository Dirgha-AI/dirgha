import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalsSubcommand } from "../approvals.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const approvalsDir = () => join(homedir(), ".dirgha", "approvals");

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(approvalsDir(), { recursive: true, force: true });
});

const REQUEST_ARGS = [
  "request",
  "--kind=tool_action",
  "--tool=wallet",
  "--action=transfer",
  "--target=acct-1",
  "--summary=Pay invoice",
  "--json",
];

async function requestApproval(): Promise<string> {
  const { code, out } = await capture(() =>
    approvalsSubcommand.run(REQUEST_ARGS, { cwd: process.cwd() }),
  );
  expect(code).toBe(0);
  const parsed = JSON.parse(out) as { ok: boolean; approval: { id: string } };
  expect(parsed.ok).toBe(true);
  return parsed.approval.id;
}

describe("dirgha approvals", () => {
  it("prints usage with no subcommand or --help", async () => {
    const help = await capture(() =>
      approvalsSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(help.code).toBe(0);
    expect(help.out).toContain("dirgha approvals <command>");
  });

  it("requires the mandatory request fields", async () => {
    const { code, out } = await capture(() =>
      approvalsSubcommand.run(["request", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { ok: boolean; error: { message: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.message).toContain("request requires --kind, --tool, --action, --target and --summary");
  });

  it("creates a local approval, lists it and approves it", async () => {
    const id = await requestApproval();

    const listed = await capture(() =>
      approvalsSubcommand.run(["list", "--status=pending", "--json"], { cwd: process.cwd() }),
    );
    expect(listed.code).toBe(0);
    const listParsed = JSON.parse(listed.out) as { ok: boolean; approvals: Array<{ id: string }> };
    expect(listParsed.approvals.map((approval) => approval.id)).toContain(id);

    const approved = await capture(() =>
      approvalsSubcommand.run(["approve", id, "--step-up=local-confirm:ok", "--json"], {
        cwd: process.cwd(),
      }),
    );
    expect(approved.code).toBe(0);
    const decision = JSON.parse(approved.out) as {
      ok: boolean;
      approval: { id: string; status: string };
    };
    expect(decision.ok).toBe(true);
    expect(decision.approval.status).toBe("approved");

    const verify = await capture(() =>
      approvalsSubcommand.run(["verify", "--json"], { cwd: process.cwd() }),
    );
    expect(verify.code).toBe(0);
    expect(JSON.parse(verify.out).ok).toBe(true);
  });

  it("denies a pending request and reports not found for an unknown id", async () => {
    const id = await requestApproval();
    const denied = await capture(() =>
      approvalsSubcommand.run(["deny", id, "--reason=no budget", "--json"], { cwd: process.cwd() }),
    );
    expect(denied.code).toBe(0);
    const parsed = JSON.parse(denied.out) as { approval: { status: string } };
    expect(parsed.approval.status).toBe("denied");

    const missing = await capture(() =>
      approvalsSubcommand.run(["show", "does-not-exist", "--json"], { cwd: process.cwd() }),
    );
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.out).error.code).toBe("not_found");
  });

  it("validates the kind and risk flags", async () => {
    const badKind = await capture(() =>
      approvalsSubcommand.run(
        ["request", "--kind=nope", "--tool=t", "--action=a", "--target=x", "--summary=s", "--json"],
        { cwd: process.cwd() },
      ),
    );
    expect(badKind.code).toBe(1);
    expect(JSON.parse(badKind.out).error.message).toContain("--kind must be one of");

    const badRisk = await capture(() =>
      approvalsSubcommand.run(
        ["request", "--kind=tool_action", "--tool=t", "--action=a", "--target=x", "--summary=s", "--risk=extreme", "--json"],
        { cwd: process.cwd() },
      ),
    );
    expect(badRisk.code).toBe(1);
    expect(JSON.parse(badRisk.out).error.message).toContain("--risk must be one of");
  });

  it("rejects an unknown approvals command", async () => {
    const { code, out } = await capture(() =>
      approvalsSubcommand.run(["frobnicate", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(1);
    expect(JSON.parse(out).error.message).toContain('unknown approvals command "frobnicate"');
  });
});
