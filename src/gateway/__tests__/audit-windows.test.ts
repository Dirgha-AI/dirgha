import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditIdentityParts,
  auditReadFlags,
  assertWindowsAuditHandleIdentity,
} from "../audit/audit-windows.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "dirgha-audit-windows-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("auditIdentityParts", () => {
  it("extracts volume, index and size from a file identity", () => {
    expect(auditIdentityParts("12:3456:789:1:2")).toEqual({
      volume: "12",
      index: "3456",
      size: "789",
    });
  });

  it("rejects malformed identities", () => {
    expect(() => auditIdentityParts("not-an-identity")).toThrow("Audit file identity is invalid");
    expect(() => auditIdentityParts("1:2:3")).toThrow("Audit file identity is invalid");
  });
});

describe("auditReadFlags", () => {
  it("reads without following symlinks", () => {
    const flags = auditReadFlags();
    expect(typeof flags).toBe("number");
    expect(flags & fs.constants.O_RDONLY).toBe(fs.constants.O_RDONLY);
    if (fs.constants.O_NOFOLLOW) {
      expect(flags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
    }
  });
});

describe("assertWindowsAuditHandleIdentity", () => {
  it("matches the result identity against the file on disk", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "ledger.jsonl");
    fs.writeFileSync(file, "abc\n", "utf8");
    const stat = fs.statSync(file, { bigint: true });
    const result = {
      volume: stat.dev.toString(),
      index: stat.ino.toString(),
      size: stat.size.toString(),
    };
    const identity = assertWindowsAuditHandleIdentity(file, result);
    expect(identity).toContain(stat.dev.toString());
    expect(identity).toContain(stat.ino.toString());
  });

  it("refuses a file whose identity does not match the handle result", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "ledger.jsonl");
    fs.writeFileSync(file, "abc\n", "utf8");
    const stat = fs.statSync(file, { bigint: true });
    expect(() =>
      assertWindowsAuditHandleIdentity(file, {
        volume: stat.dev.toString(),
        index: stat.ino.toString(),
        size: (stat.size + 1n).toString(),
      }),
    ).toThrow(/Audit file changed after verified Windows handle access/);
  });

  it("refuses a symlink (when creatable) or a directory", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "ledger.jsonl");
    fs.writeFileSync(target, "abc\n", "utf8");
    const link = path.join(dir, "link.jsonl");
    let createdLink = false;
    try {
      fs.symlinkSync(target, link);
      createdLink = true;
    } catch {
      // Unprivileged Windows hosts may refuse symlink creation; the
      // directory refusal below still exercises the non-regular-file path.
    }
    if (createdLink) {
      expect(() =>
        assertWindowsAuditHandleIdentity(link, { volume: "1", index: "2", size: "3" }),
      ).toThrow(/not a regular non-reparse file/);
    }
    expect(() =>
      assertWindowsAuditHandleIdentity(dir, { volume: "1", index: "2", size: "3" }),
    ).toThrow(/not a regular non-reparse file/);
  });
});
