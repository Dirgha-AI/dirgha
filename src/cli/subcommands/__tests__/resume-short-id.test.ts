/**
 * `dirgha resume <id>` accepts unambiguous session-id prefixes — the 8-char
 * ids shown by `history`, `sessions tree` and the TUI sidebar (SANC-830).
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resumeSubcommand } from "../resume.js";

const SESSION_A = "61d395f2-1111-4a2b-8c3d-000000000001";
const SESSION_B = "61d395f2-2222-4a2b-8c3d-000000000002";
const SESSION_C = "99aa0000-3333-4a2b-8c3d-000000000003";

let root: string;
let out: string[];
let err: string[];
let savedDir: string | undefined;
let originalOut: typeof process.stdout.write;
let originalErr: typeof process.stderr.write;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dirgha-resume-short-"));
  const dir = join(root, "sessions");
  mkdirSync(dir, { recursive: true });
  for (const id of [SESSION_A, SESSION_B, SESSION_C]) {
    const line = JSON.stringify({
      type: "message",
      ts: "2027-01-01T00:00:00.000Z",
      message: { role: "user", content: "hello" },
    });
    writeFileSync(join(dir, `${id}.jsonl`), `${line}\n`, "utf8");
  }
  savedDir = process.env.DIRGHA_SESSIONS_DIR;
  process.env.DIRGHA_SESSIONS_DIR = dir;
  out = [];
  err = [];
  originalOut = process.stdout.write;
  originalErr = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stdout.write = originalOut;
  process.stderr.write = originalErr;
  if (savedDir === undefined) delete process.env.DIRGHA_SESSIONS_DIR;
  else process.env.DIRGHA_SESSIONS_DIR = savedDir;
  rmSync(root, { recursive: true, force: true });
});

describe("dirgha resume short ids", () => {
  it("resolves an unambiguous prefix to the full session id", async () => {
    const code = await resumeSubcommand.run(["99aa"]);
    expect(code).toBe(0);
    expect(out.join("")).toContain(`Resume session ${SESSION_C}`);
  });

  it("lists the candidates when a prefix matches more than one session", async () => {
    const code = await resumeSubcommand.run(["61d395f2"]);
    expect(code).toBe(1);
    const text = err.join("");
    expect(text).toContain("ambiguous");
    expect(text).toContain(SESSION_A);
    expect(text).toContain(SESSION_B);
  });

  it("still reports an unknown id as not found", async () => {
    const code = await resumeSubcommand.run(["deadbeef"]);
    expect(code).toBe(1);
    expect(err.join("")).toContain("not found");
    expect(err.join("")).toContain("dirgha resume");
  });

  it("keeps accepting the full id", async () => {
    const code = await resumeSubcommand.run([SESSION_A]);
    expect(code).toBe(0);
    expect(out.join("")).toContain(`Resume session ${SESSION_A}`);
  });
});
