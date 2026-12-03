import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  hydrateEnvFromKeyStore,
  keyStorePath,
  readKeyStore,
  saveKey,
} from "../keystore.js";

// Only `rename` is replaced below; every other node:fs/promises binding is the
// real one. The failure code is toggled per test so unrelated cases keep the
// genuine atomic-rename behaviour.
const renameControl = vi.hoisted(() => ({ code: null as string | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const code = renameControl.code;
      if (code) {
        const error = new Error(`rename failed: ${code}`) as NodeJS.ErrnoException;
        error.code = code;
        throw error;
      }
      return actual.rename(from, to);
    },
  };
});

let dir = "";
let path = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dirgha-keystore-"));
  path = join(dir, "nested", "keys.json");
  renameControl.code = null;
});

afterEach(() => {
  renameControl.code = null;
  rmSync(dir, { recursive: true, force: true });
});

import { canRestrictWindowsAcl } from "../../utils/fs.js";

/**
 * `saveKey` writes the key file through `writePrivateFile`, which restricts the
 * DACL. A Windows host without WRITE_DAC on this volume (an unelevated shell on
 * a secondary drive) refuses that, so these cases are skipped with a reason
 * rather than reported as a failure. See utils/fs.ts canRestrictWindowsAcl.
 */
const DACL_WRITABLE = process.platform !== "win32" || canRestrictWindowsAcl();

describe("readKeyStore", () => {
  it("returns an empty object for a missing file, empty file and corrupt JSON", async () => {
    expect(await readKeyStore(path)).toEqual({});
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(path, "", "utf8");
    expect(await readKeyStore(path)).toEqual({});
    writeFileSync(path, "{oops", "utf8");
    expect(await readKeyStore(path)).toEqual({});
  });

  it("parses a valid store verbatim", async () => {
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(path, JSON.stringify({ A_API_KEY: "one" }), "utf8");
    expect(await readKeyStore(path)).toEqual({ A_API_KEY: "one" });
  });
});

describe.skipIf(!DACL_WRITABLE)("saveKey", () => {
  it("creates the parent directory and restricts the key file to the current user", async () => {
    await saveKey("OPENROUTER_API_KEY", "sk-or", path);
    if (process.platform === "win32") {
      const icacls = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      const acl = execFileSync(icacls, [path], { encoding: "utf8" });
      expect(acl).not.toContain("BUILTIN\\Users:");
      expect(acl).not.toContain("Everyone:");
      expect(acl).not.toMatch(/\(I\)/);
    } else {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      OPENROUTER_API_KEY: "sk-or",
    });
  });

  it("merges with existing keys and hydrates process.env", async () => {
    await saveKey("A_API_KEY", "a", path);
    await saveKey("B_API_KEY", "b", path);
    expect(await readKeyStore(path)).toEqual({ A_API_KEY: "a", B_API_KEY: "b" });
    expect(process.env.A_API_KEY).toBe("a");
    expect(process.env.B_API_KEY).toBe("b");
    delete process.env.A_API_KEY;
    delete process.env.B_API_KEY;
  });

  it("leaves no temporary files behind", async () => {
    await saveKey("A_API_KEY", "a", path);
    delete process.env.A_API_KEY;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ A_API_KEY: "a" });
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(join(dir, "nested"))).toEqual(["keys.json"]);
  });
});

describe.skipIf(!DACL_WRITABLE)("saveKey rename fallback", () => {
  it("copies the temp file over the target when rename fails with EPERM", async () => {
    renameControl.code = "EPERM";

    await saveKey("OPENROUTER_API_KEY", "sk-or", path);

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      OPENROUTER_API_KEY: "sk-or",
    });
    expect(process.env.OPENROUTER_API_KEY).toBe("sk-or");
    expect(readdirSync(join(dir, "nested"))).toEqual(["keys.json"]);
    delete process.env.OPENROUTER_API_KEY;
  });

  it("rethrows other rename failures and removes the temp file", async () => {
    renameControl.code = "ENOSPC";

    await expect(saveKey("A_API_KEY", "a", path)).rejects.toThrow("ENOSPC");

    expect(existsSync(path)).toBe(false);
    expect(readdirSync(join(dir, "nested"))).toEqual([]);
  });
});

describe("hydrateEnvFromKeyStore", () => {
  it("never overrides a shell value, but fills unset and empty ones", async () => {
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ SET: "file", UNSET: "file", EMPTY: "file", BLANK: " " }),
      "utf8"
    );
    const env: NodeJS.ProcessEnv = { SET: "shell", EMPTY: "" };

    const hydrated = await hydrateEnvFromKeyStore(env, path);

    expect(env).toMatchObject({
      SET: "shell",
      UNSET: "file",
      EMPTY: "file",
      BLANK: " ",
    });
    expect(hydrated.sort()).toEqual(["BLANK", "EMPTY", "UNSET"]);
  });

  it("ignores non-string values", async () => {
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(path, JSON.stringify({ NUM: 42, OK: "v" }), "utf8");
    const env: NodeJS.ProcessEnv = {};
    expect(await hydrateEnvFromKeyStore(env, path)).toEqual(["OK"]);
    expect(env.NUM).toBeUndefined();
  });

  it("does not warn on stderr when the store is unreadable", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await hydrateEnvFromKeyStore({}, path)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });
});

describe("keyStorePath", () => {
  it("points at <home>/.dirgha/keys.json under the (hermetic) home", () => {
    // The default-argument path every caller takes. The suite's hermetic setup
    // points os.homedir() at a throwaway sandbox, so this asserts the shape
    // without touching the real ~/.dirgha.
    expect(keyStorePath()).toBe(join(homedir(), ".dirgha", "keys.json"));
  });
});
