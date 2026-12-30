import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUDIT_APPEND_INTENT_FILE,
  AUDIT_HASH_VERSION,
  AUDIT_LOCK_TIMEOUT_MS,
  AUDIT_WORKSPACE_ID_FILE,
  assertNoLinkedSegments,
  auditWorkspaceId,
  canonicalWorkspace,
  comparablePath,
  ensureAuditWorkspaceId,
  normalizeAuditPublicKey,
  pathEntryExists,
  workspaceAuditPath,
} from "../audit/audit-storage.js";

import { assertHermeticHome } from "./hermetic-home.js";

assertHermeticHome();

const dirs: string[] = [];

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "dirgha-audit-storage-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("audit storage constants", () => {
  it("pins the workspace file names, hash version and lock timeout", () => {
    expect(AUDIT_WORKSPACE_ID_FILE).toBe("audit_workspace_id");
    expect(AUDIT_APPEND_INTENT_FILE).toBe("gateway_audit.intent");
    expect(AUDIT_HASH_VERSION).toBe(2);
    expect(AUDIT_LOCK_TIMEOUT_MS).toBe(120_000);
  });
});

describe("normalizeAuditPublicKey", () => {
  it("lowercases and trims a valid 64-hex key", () => {
    const key = "A".repeat(64);
    expect(normalizeAuditPublicKey(`  ${key}  `, "Audit key")).toBe("a".repeat(64));
  });

  it("rejects malformed keys and names the label", () => {
    expect(() => normalizeAuditPublicKey("xyz", "Audit key")).toThrow(
      /Audit key is not a valid Ed25519 public key/,
    );
    expect(() => normalizeAuditPublicKey("a".repeat(63), "Audit key")).toThrow(
      /not a valid Ed25519 public key/,
    );
  });
});

describe("workspace paths", () => {
  it("resolves a real directory and rejects a file path", async () => {
    const cwd = await tempWorkspace();
    expect(canonicalWorkspace(cwd)).toBe(fs.realpathSync.native(cwd));

    const file = path.join(cwd, "not-a-dir");
    fs.writeFileSync(file, "x", "utf8");
    expect(() => canonicalWorkspace(file)).toThrow(/Audit workspace is not a directory/);
  });

  it("keeps workspace audit paths inside the workspace", async () => {
    const cwd = await tempWorkspace();
    const dataPath = workspaceAuditPath(cwd, ["data", "keys"]);
    expect(dataPath).toBe(path.join(canonicalWorkspace(cwd), "data", "keys"));

    expect(() => workspaceAuditPath(cwd, ["..", "escape"])).toThrow(/must be relative/);
    expect(() => workspaceAuditPath(cwd, ["/abs"])).toThrow(/must be relative/);
    expect(() => assertNoLinkedSegments(cwd, ["a/b"])).not.toThrow();
  });

  it("derives and persists a sha256 workspace id", async () => {
    const cwd = await tempWorkspace();
    const expectedId = crypto.createHash("sha256").update(canonicalWorkspace(cwd)).digest("hex");
    expect(auditWorkspaceId(cwd)).toBe(expectedId);
    fs.mkdirSync(path.join(cwd, "data", "keys"), { recursive: true, mode: 0o700 });
    const persisted = ensureAuditWorkspaceId(cwd);
    expect(persisted).toBe(expectedId);
    expect(auditWorkspaceId(cwd)).toBe(expectedId);
    const idPath = workspaceAuditPath(cwd, ["data", "keys", AUDIT_WORKSPACE_ID_FILE]);
    expect(fs.existsSync(idPath)).toBe(true);
    expect(fs.readFileSync(idPath, "utf8")).toBe(expectedId);
  });

  it("detects existing and missing path entries", async () => {
    const cwd = await tempWorkspace();
    expect(pathEntryExists(joinPath(cwd, "missing"))).toBe(false);
    expect(pathEntryExists(cwd)).toBe(true);
  });

  it("compares paths according to the platform case sensitivity", () => {
    const mixed = "Dirgha/Path";
    expect(comparablePath(mixed)).toBe(process.platform === "win32" ? mixed.toLowerCase() : mixed);
  });
});

function joinPath(root: string, name: string): string {
  return path.join(root, name);
}
