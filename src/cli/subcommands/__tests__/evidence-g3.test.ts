/**
 * Offline CLI tests for Trace-Safety G3 flags on `dirgha evidence verify`:
 * `--anchor`, `--deployment` and `--rollback`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evidenceSubcommand } from "../evidence.js";
import { G3_FIXTURE_NOW } from "../../../evidence/__tests__/support/g3-fixtures.js";
import type { ReleaseVerificationReport } from "../../../evidence/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "trace-safety-g3");
const PROFILE = join(ROOT, "profile.json");
const TRUST_STORE = join(ROOT, "trust-store.json");
const VALID = join(ROOT, "valid");
const TRUNCATED = join(ROOT, "truncated");
const ARTIFACTS = join(ROOT, "artifacts");

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-g3-cli-"));
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function artifact(name: string): string {
  return join(ARTIFACTS, name);
}

function verifyArgs(dossier: string, extra: string[] = []): string[] {
  return [
    "verify",
    dossier,
    "--profile",
    PROFILE,
    "--trust-store",
    TRUST_STORE,
    "--now",
    G3_FIXTURE_NOW,
    ...extra,
  ];
}

function validG3Args(extra: string[] = []): string[] {
  return verifyArgs(VALID, [
    "--anchor",
    artifact("anchor.valid.json"),
    "--deployment",
    artifact("deployment.valid.json"),
    "--rollback",
    artifact("rollback.valid.json"),
    ...extra,
  ]);
}

describe("dirgha evidence verify G3 flags", () => {
  it("verifies, completes and anchors the committed valid G3 fixture", async () => {
    const exit = await evidenceSubcommand.run(validG3Args(), { cwd: directory });
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.truncationResistant).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.anchor).toMatchObject({ supplied: true, verified: true, coversCount: 2 });
    expect(report.deployment).toMatchObject({
      verified: true,
      observed: true,
      deployed: true,
      instanceId: "inst-fixture-prod-01",
    });
    expect(report.rollback).toMatchObject({
      action: "rollback",
      verified: true,
      observed: true,
      succeeded: true,
    });
    expect(stderrText()).toBe("");
  });

  it("accepts a safe-stop receipt as the rollback/kill result", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(VALID, [
        "--anchor",
        artifact("anchor.valid.json"),
        "--deployment",
        artifact("deployment.valid.json"),
        "--rollback",
        artifact("safe-stop.valid.json"),
      ]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.rollback).toMatchObject({ action: "safe-stop", succeeded: true });
  });

  it("exits 1 without an anchor and reports it is not truncation-resistant", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(VALID, [
        "--deployment",
        artifact("deployment.valid.json"),
        "--rollback",
        artifact("rollback.valid.json"),
      ]),
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.truncationResistant).toBe(false);
    expect(report.anchor).toEqual({ supplied: false, verified: false, trustedTime: false });
    expect(report.warnings.join("\n")).toContain("anchor.absent");
    expect(report.errors.join("\n")).toContain("clause.chain.anchor");
  });

  it.each([
    [
      "anchor mismatch",
      ["--anchor", "anchor.mismatch.json", "--deployment", "deployment.valid.json", "--rollback", "rollback.valid.json"],
      "anchor.checkpoint_binding",
    ],
    [
      "stale anchor",
      ["--anchor", "anchor.stale.json", "--deployment", "deployment.valid.json", "--rollback", "rollback.valid.json"],
      "anchor.stale",
    ],
    [
      "tampered anchor",
      ["--anchor", "anchor.tampered.json", "--deployment", "deployment.valid.json", "--rollback", "rollback.valid.json"],
      "anchor.signature",
    ],
    [
      "claimed trusted time",
      ["--anchor", "anchor.trusted-time.json", "--deployment", "deployment.valid.json", "--rollback", "rollback.valid.json"],
      "anchor.time_source",
    ],
    [
      "wrong deployment digest",
      ["--anchor", "anchor.valid.json", "--deployment", "deployment.wrong-digest.json", "--rollback", "rollback.valid.json"],
      "deployment.release_digest",
    ],
    [
      "tampered deployment",
      ["--anchor", "anchor.valid.json", "--deployment", "deployment.tampered.json", "--rollback", "rollback.valid.json"],
      "deployment.signature",
    ],
    [
      "unobserved rollback",
      ["--anchor", "anchor.valid.json", "--deployment", "deployment.valid.json", "--rollback", "rollback.not-observed.json"],
      "rollback.result_observed",
    ],
    [
      "tampered rollback",
      ["--anchor", "anchor.valid.json", "--deployment", "deployment.valid.json", "--rollback", "rollback.tampered.json"],
      "rollback.signature",
    ],
    [
      "rollback for a different instance",
      ["--anchor", "anchor.valid.json", "--deployment", "deployment.valid.json", "--rollback", "rollback.wrong-instance.json"],
      "rollback.instance_id",
    ],
    [
      "deployment for a different environment",
      ["--anchor", "anchor.valid.json", "--deployment", "deployment.wrong-environment.json"],
      "deployment.environment",
    ],
  ])("exits 1 for %s naming %s", async (_name, flags, expected) => {
    const resolved = flags.map((value) =>
      value.startsWith("anchor.") || value.startsWith("deployment.") || value.startsWith("rollback.")
        ? artifact(value)
        : value,
    );
    const exit = await evidenceSubcommand.run(verifyArgs(VALID, resolved), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified && report.complete).toBe(false);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.errors.join("\n")).toContain(expected);
  });

  it("exits 1 when the truncated package is checked against the external anchor", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(TRUNCATED, ["--anchor", artifact("anchor.valid.json")]),
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.truncationResistant).toBe(false);
    expect(report.errors.join("\n")).toContain(
      "truncated: anchor covers 2 receipts but only 1 are present",
    );
    expect(report.errors.join("\n")).toContain("anchor.checkpoint_binding");
  });

  it("exits 2 on a deployment receipt with a missing instance id", async () => {
    const deployment = JSON.parse(
      await readFile(artifact("deployment.valid.json"), "utf8"),
    ) as { instance: Record<string, unknown> };
    delete deployment.instance.instanceId;
    const path = join(directory, "missing-instance.json");
    await writeFile(path, `${JSON.stringify(deployment, null, 2)}\n`, "utf8");
    const exit = await evidenceSubcommand.run(
      verifyArgs(VALID, [
        "--anchor",
        artifact("anchor.valid.json"),
        "--deployment",
        path,
        "--rollback",
        artifact("rollback.valid.json"),
      ]),
      { cwd: directory },
    );
    expect(exit).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
    expect(stderrText()).toContain("instance.instanceId is required");
    expect(stdoutText()).toBe("");
  });

  it("exits 2 on malformed anchor, deployment or rollback JSON", async () => {
    const bad = join(directory, "bad.json");
    await writeFile(bad, '{"schema":', "utf8");
    expect(
      await evidenceSubcommand.run(verifyArgs(VALID, ["--anchor", bad]), { cwd: directory }),
    ).toBe(2);
    expect(stderrText()).toContain("malformed anchor JSON");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(verifyArgs(VALID, ["--deployment", bad]), { cwd: directory }),
    ).toBe(2);
    expect(stderrText()).toContain("malformed deployment receipt JSON");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(verifyArgs(VALID, ["--rollback", bad]), { cwd: directory }),
    ).toBe(2);
    expect(stderrText()).toContain("malformed rollback receipt JSON");
    expect(stdoutText()).toBe("");
  });

  it("exits 1 when the anchor file sits inside the dossier package directory", async () => {
    const packageDir = join(directory, "package");
    await cp(VALID, packageDir, { recursive: true });
    const inside = join(packageDir, "anchor.json");
    await writeFile(inside, await readFile(artifact("anchor.valid.json"), "utf8"), "utf8");
    const exit = await evidenceSubcommand.run(
      verifyArgs(packageDir, [
        "--anchor",
        inside,
        "--deployment",
        artifact("deployment.valid.json"),
        "--rollback",
        artifact("rollback.valid.json"),
      ]),
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.errors.join("\n")).toContain("anchor.detached");
    expect(report.errors.join("\n")).toContain(
      "anchor file is inside the dossier package directory",
    );
  });

  it("renders G3 summaries in --text output", async () => {
    const exit = await evidenceSubcommand.run(validG3Args(["--text"]), { cwd: directory });
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Verified: true");
    expect(text).toContain("Complete: true");
    expect(text).toContain("Truncation resistant: true");
    expect(text).toContain("Anchor: anchor-fixture-2026-12-26");
    expect(text).toContain("Deployment: dep-fixture-2026-12-26");
    expect(text).toContain("Rollback: rb-fixture-2026-12-26");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
  });

  it("fails an anchor older than --max-anchor-age-ms (N6)", async () => {
    const exit = await evidenceSubcommand.run(
      validG3Args(["--now", "2026-12-28T22:00:00Z", "--max-anchor-age-ms", "86400000"]),
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("anchor.stale");
    expect(report.errors.join("\n")).toContain("maxAnchorAgeMs 86400000");
  });

  it("exits 2 on an invalid --max-anchor-age-ms value", async () => {
    expect(
      await evidenceSubcommand.run(validG3Args(["--max-anchor-age-ms", "abc"]), {
        cwd: directory,
      }),
    ).toBe(2);
    expect(stderrText()).toContain("--max-anchor-age-ms must be a non-negative integer");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(validG3Args(["--max-anchor-age-ms", "-5"]), {
        cwd: directory,
      }),
    ).toBe(2);
    expect(stderrText()).toContain("--max-anchor-age-ms must be a non-negative integer");
    expect(stdoutText()).toBe("");
  });

  it("documents the G3 flags in --help", async () => {
    expect(await evidenceSubcommand.run(["--help"], { cwd: directory })).toBe(0);
    const help = stdoutText();
    expect(help).toContain("--anchor");
    expect(help).toContain("--max-anchor-age-ms");
    expect(help).toContain("--deployment");
    expect(help).toContain("--rollback");
    expect(help).toContain("evidence.anchor/1");
    expect(help).toContain("evidence.deployment/1");
    expect(help).toContain("evidence.rollback/1");
    expect(help).toContain("NOT_ASSESSED");
  });

  it("exits 2 when G3 flags are used without release-mode inputs", async () => {
    expect(
      await evidenceSubcommand.run(["verify", VALID, "--anchor", artifact("anchor.valid.json")], {
        cwd: directory,
      }),
    ).toBe(2);
    expect(stderrText()).toContain("requires --profile");
    stderr.mockClear();
    expect(await evidenceSubcommand.run(["verify", VALID, "--anchor"], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain("--anchor requires a path");
    expect(stdoutText()).toBe("");
  });
});
