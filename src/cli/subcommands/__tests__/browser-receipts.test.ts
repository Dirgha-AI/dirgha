import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendBrowserReceipt,
  browserSubcommand,
  computeBrowserReceiptHash,
  parseBrowserReceiptsArgs,
  verifyBrowserReceiptChain,
  type BrowserReceiptEntry,
  type BrowserReceiptOutcome,
} from "../browser.js";

function captureStream(stream: NodeJS.WriteStream): { text(): string; restore(): void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "dirgha-browser-receipts-cwd-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

async function runBrowser(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = captureStream(process.stdout);
  const err = captureStream(process.stderr);
  let code: number;
  try {
    code = await browserSubcommand.run(argv, { cwd });
  } finally {
    out.restore();
    err.restore();
  }
  return { code, out: out.text(), err: err.text() };
}

function runVerify(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return runBrowser(["receipts", "verify", ...args]);
}

/** Write a 3-entry chain (completed, blocked, error) via the slice-3 writer. */
async function writeChain(path: string): Promise<void> {
  const specs: Array<{ outcome: BrowserReceiptOutcome; exitCode: number }> = [
    { outcome: "completed", exitCode: 0 },
    { outcome: "blocked", exitCode: 3 },
    { outcome: "error", exitCode: 2 },
  ];
  for (let i = 0; i < specs.length; i++) {
    await appendBrowserReceipt({
      path,
      url: "https://example.com",
      finalUrl: specs[i].outcome === "completed" ? "https://example.com/" : null,
      actions: [
        {
          kind: "goto",
          selector: null,
          ok: specs[i].outcome === "completed",
          gate: specs[i].outcome === "blocked" ? "denied" : "allow",
        },
      ],
      outcome: specs[i].outcome,
      exitCode: specs[i].exitCode,
      now: new Date(`2026-12-07T00:0${i}:00.000Z`),
    });
  }
}

function readLines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim().length > 0);
}

function writeLines(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

/** Pin mtime to a fixed past instant so any rewrite by verify is detectable. */
function snapshot(path: string): { content: string; mtimeMs: number } {
  const past = new Date("2020-01-01T00:00:00.000Z");
  utimesSync(path, past, past);
  return { content: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs };
}

function expectUnchanged(path: string, before: { content: string; mtimeMs: number }): void {
  expect(readFileSync(path, "utf8")).toBe(before.content);
  expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
}

describe("dirgha browser receipts verify (slice 4)", () => {
  it("valid chain written via appendBrowserReceipt verifies exit 0 and is left untouched", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);
    const before = snapshot(path);

    const { code, out, err } = await runVerify([path]);

    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out).toContain(`browser receipts verify: ${path}`);
    expect(out).toContain("valid: 3 entries (completed: 1, blocked: 1, error: 1)");
    expectUnchanged(path, before);
  });

  it("--json prints a single JSON object for a valid chain", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);

    const { code, out, err } = await runVerify([path, "--json"]);

    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(out)).toEqual({
      path,
      valid: true,
      entries: 3,
      verifiedEntries: 3,
      outcomes: { completed: 1, blocked: 1, error: 1 },
      firstBadLine: null,
      firstBadIndex: null,
      reason: null,
      detail: null,
    });
  });

  it("tampered middle entry fails exit 1 with hash-mismatch at line 2 (index 1)", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);
    const lines = readLines(path);
    const tampered = JSON.parse(lines[1]) as Record<string, unknown>;
    tampered.outcome = "error"; // was "blocked"; hash left stale
    lines[1] = JSON.stringify(tampered);
    writeLines(path, lines);
    const before = snapshot(path);

    const { code, out, err } = await runVerify([path, "--json"]);

    expect(code).toBe(1);
    expect(err).toBe("");
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      path,
      valid: false,
      entries: 3,
      verifiedEntries: 1,
      outcomes: { completed: 1, blocked: 0, error: 0 },
      firstBadLine: 2,
      firstBadIndex: 1,
      reason: "hash-mismatch",
    });
    expect(String(parsed.detail)).toContain("recomputed");
    expectUnchanged(path, before);
  });

  it("deleted middle entry fails exit 1 with chain-break at the following entry", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);
    const lines = readLines(path);
    writeLines(path, [lines[0], lines[2]]);

    const { code, out, err } = await runVerify([path]);

    expect(code).toBe(1);
    expect(err).toBe("");
    expect(out).toContain("invalid: chain-break at line 2 (index 1)");
    expect(out).toContain("entries: 2, verified: 1 (completed: 1, blocked: 0, error: 0)");
  });

  it("truncated last line fails exit 1 with malformed-json at line 3 (index 2)", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);
    const lines = readLines(path);
    lines[2] = lines[2].slice(0, 20);
    writeLines(path, lines);

    const { code, out, err } = await runVerify([path]);

    expect(code).toBe(1);
    expect(err).toBe("");
    expect(out).toContain("invalid: malformed-json at line 3 (index 2)");
    expect(out).toContain("entries: 3, verified: 2");
  });

  it("entry with a missing field fails exit 1 with missing-fields", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);
    const lines = readLines(path);
    const broken = JSON.parse(lines[1]) as Record<string, unknown>;
    delete broken.hash;
    lines[1] = JSON.stringify(broken);
    writeLines(path, lines);

    const { code, out, err } = await runVerify([path]);

    expect(code).toBe(1);
    expect(err).toBe("");
    expect(out).toContain("invalid: missing-fields at line 2 (index 1)");
    expect(out).toContain('"hash"');
  });

  it("empty file is valid with count 0 (exit 0)", async () => {
    const path = join(cwd, "receipts.jsonl");
    writeFileSync(path, "", "utf8");

    const { code, out, err } = await runVerify([path]);

    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("valid: 0 entries (completed: 0, blocked: 0, error: 0)");
    expect(verifyBrowserReceiptChain("")).toMatchObject({
      valid: true,
      entries: 0,
      verifiedEntries: 0,
      firstBadLine: null,
      firstBadIndex: null,
      reason: null,
    });
  });

  it("missing file fails exit 1 as unreadable, in human and --json modes", async () => {
    const path = join(cwd, "does-not-exist.jsonl");

    const human = await runVerify([path]);
    expect(human.code).toBe(1);
    expect(human.out).toContain("invalid: unreadable:");
    expect(human.out).toContain("cannot read receipts file");

    const json = await runVerify([path, "--json"]);
    expect(json.code).toBe(1);
    expect(json.err).toBe("");
    expect(JSON.parse(json.out)).toMatchObject({
      path,
      valid: false,
      entries: 0,
      verifiedEntries: 0,
      outcomes: { completed: 0, blocked: 0, error: 0 },
      firstBadLine: null,
      firstBadIndex: null,
      reason: "unreadable",
    });
  });

  it("a directory path is unreadable (exit 1), not a usage error", async () => {
    const dir = join(cwd, "receipts-dir");
    mkdirSync(dir);

    const { code, out } = await runVerify([dir]);

    expect(code).toBe(1);
    expect(out).toContain("invalid: unreadable:");
  });

  it("--help at receipts and verify level exits 0 with zero side effects", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);
    const before = snapshot(path);

    const verifyHelp = await runVerify([path, "--help"]);
    expect(verifyHelp.code).toBe(0);
    expect(verifyHelp.err).toBe("");
    expect(verifyHelp.out).toContain("usage: dirgha browser receipts verify <path> [--json]");
    expect(verifyHelp.out).toContain("hash-mismatch");

    const receiptsHelp = await runBrowser(["receipts", "--help"]);
    expect(receiptsHelp.code).toBe(0);
    expect(receiptsHelp.out).toContain("verify <path>");

    expectUnchanged(path, before);
  });

  it("usage errors exit 2 on stderr: missing path, unknown subcommand, extra positional", async () => {
    const path = join(cwd, "receipts.jsonl");
    await writeChain(path);

    const missing = await runVerify([]);
    expect(missing.code).toBe(2);
    expect(missing.out).toBe("");
    expect(missing.err).toContain("missing <path>");

    const unknown = await runBrowser(["receipts", "frobnicate", path]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('unknown subcommand "frobnicate"');

    const extra = await runVerify([path, path]);
    expect(extra.code).toBe(2);
    expect(extra.err).toContain("expected exactly one <path>, got 2");
  });

  it("slice-5 tab field: written entries verify, legacy no-tab entries still verify, invalid tab fails missing-fields", async () => {
    const path = join(cwd, "tabbed.jsonl");
    const entry = await appendBrowserReceipt({
      path,
      url: "https://example.com",
      finalUrl: null,
      tab: "alpha",
      actions: [{ kind: "goto", selector: null, ok: false, gate: "denied" }],
      outcome: "blocked",
      exitCode: 3,
    });
    expect(entry.tab).toBe("alpha");
    expect(verifyBrowserReceiptChain(readFileSync(path, "utf8")).valid).toBe(true);
    const tabbedRun = await runVerify([path]);
    expect(tabbedRun.code).toBe(0);

    // Legacy pre-tab entry: same body minus `tab`, hash recomputed over it.
    const legacyRest = JSON.parse(JSON.stringify(entry)) as Record<string, unknown>;
    delete legacyRest.tab;
    delete legacyRest.hash;
    const legacy = {
      ...legacyRest,
      hash: computeBrowserReceiptHash(
        legacyRest as unknown as Omit<BrowserReceiptEntry, "hash">,
      ),
    };
    const legacyPath = join(cwd, "legacy.jsonl");
    writeFileSync(legacyPath, `${JSON.stringify(legacy)}\n`, "utf8");
    expect(verifyBrowserReceiptChain(readFileSync(legacyPath, "utf8")).valid).toBe(true);
    const legacyRun = await runVerify([legacyPath]);
    expect(legacyRun.code).toBe(0);

    // Invalid tab value (hash recomputed correctly) is a shape failure.
    const badRest = JSON.parse(JSON.stringify(entry)) as Record<string, unknown>;
    badRest.tab = "bad name";
    delete badRest.hash;
    const bad = {
      ...badRest,
      hash: computeBrowserReceiptHash(
        badRest as unknown as Omit<BrowserReceiptEntry, "hash">,
      ),
    };
    const badPath = join(cwd, "bad-tab.jsonl");
    writeFileSync(badPath, `${JSON.stringify(bad)}\n`, "utf8");
    const badResult = verifyBrowserReceiptChain(readFileSync(badPath, "utf8"));
    expect(badResult.valid).toBe(false);
    expect(badResult.reason).toBe("missing-fields");
    expect(String(badResult.detail)).toContain('"tab"');
  });

  it("parser is pure and help wins over other argv problems", () => {
    expect(parseBrowserReceiptsArgs(["verify", "--help"])).toMatchObject({
      help: true,
      helpTopic: "verify",
    });
    expect(parseBrowserReceiptsArgs(["verify", join(cwd, "r.jsonl"), "--json"])).toMatchObject({
      subcommand: "verify",
      json: true,
      help: false,
    });
    expect(parseBrowserReceiptsArgs(["verify", "--bogus"])).toMatchObject({
      error: "unknown option: --bogus",
    });
  });
});
