/**
 * CLI help inertness + credential hygiene (design parity GAP-25/28/29).
 *
 * - `doctor/hardware/history/state --help` print usage and exit 0 without
 *   running the verb (no probes, no DB reads as a side effect of asking).
 * - `keys get` masks by default; `--raw` prints the full value only with an
 *   explicit stderr warning.
 * - `logout` clears every credential store login writes, reports per store,
 *   and exits non-zero when a store cannot be cleared.
 *
 * All secrets here are fake canaries. The vitest hermetic-home setup points
 * HOME at a temp dir, so `~/.dirgha/*` writes stay inside the sandbox.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { doctorSubcommand } from "../doctor.js";
import { hardwareSubcommand } from "../hardware.js";
import { historySubcommand } from "../history.js";
import { stateSubcommand } from "../state.js";
import { keysSubcommand } from "../keys.js";
import { runLogin } from "../login.js";
import { runLogout } from "../logout.js";
import { PROVIDERS } from "../../../auth/providers.js";

const CANARY = "sk-canary-1234567890abcdef";
const dirghaDir = join(homedir(), ".dirgha");
const storePath = (name: string) => join(dirghaDir, name);

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    text: () => stripAnsi(out.join("")),
    errText: () => stripAnsi(err.join("")),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

const saved = new Map<string, string | null>();
function backup(name: string): void {
  const path = storePath(name);
  saved.set(name, existsSync(path) && !join(path).endsWith(".dir") ? safeRead(path) : null);
}
function safeRead(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
function restoreAll(): void {
  for (const [name, content] of saved) {
    const path = storePath(name);
    rmSync(path, { recursive: true, force: true });
    if (content !== null) {
      mkdirSync(dirghaDir, { recursive: true });
      writeFileSync(path, content);
    }
  }
  saved.clear();
}

const STORE_FILES = ["credentials.json", "keys.json", "keypool.json", "control-plane.json", "auth.json"];
let savedEnv: string | undefined;

beforeEach(() => {
  savedEnv = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  for (const name of STORE_FILES) backup(name);
  mkdirSync(dirghaDir, { recursive: true });
});

afterEach(() => {
  restoreAll();
  if (savedEnv === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedEnv;
});

describe("--help is inert on previously bare verbs (GAP-25)", () => {
  it("doctor --help prints usage, exit 0, and beats --send-crash-report", async () => {
    const cap = capture();
    try {
      expect(await doctorSubcommand.run(["--help"], { cwd: "." })).toBe(0);
      expect(await doctorSubcommand.run(["--help", "--send-crash-report"], { cwd: "." })).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.text()).toContain("usage: dirgha doctor");
  });

  it("hardware/history/state --help print usage and exit 0", async () => {
    const cap = capture();
    try {
      expect(await hardwareSubcommand.run(["--help"], { cwd: "." })).toBe(0);
      expect(await historySubcommand.run(["--help"])).toBe(0);
      expect(await stateSubcommand.run(["-h"])).toBe(0);
    } finally {
      cap.restore();
    }
    const text = cap.text();
    expect(text).toContain("usage: dirgha hardware");
    expect(text).toContain("usage: dirgha history");
    expect(text).toContain("usage: dirgha state");
  });

  it("login --help exits 0 without starting any sign-in flow", async () => {
    const cap = capture();
    try {
      expect(await runLogin(["--help"])).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.text()).toContain("usage: dirgha login");
  });
});

describe("login --provider resolves the canonical registry", () => {
  it.each(PROVIDERS.map((p) => [p.id, p.envVars[0]] as const))(
    "login --provider=%s stores the canonical %s key",
    async (id, env) => {
      const cap = capture();
      try {
        expect(await runLogin([`--provider=${id}`, `--key=${CANARY}`])).toBe(0);
      } finally {
        cap.restore();
      }
      const stored = JSON.parse(readFileSync(storePath("keys.json"), "utf8")) as Record<string, string>;
      expect(stored[env]).toBe(CANARY);
      expect(cap.text()).toContain(`Stored ${env}`);
      // The inline-key warning must survive the registry refactor.
      expect(cap.errText()).toContain("visible in shell history");
    },
  );

  it("accepts a provider id case-insensitively (the DeepSeek regression)", async () => {
    const cap = capture();
    try {
      expect(await runLogin(["--provider=DEEPSEEK", `--key=${CANARY}`])).toBe(0);
    } finally {
      cap.restore();
    }
    const stored = JSON.parse(readFileSync(storePath("keys.json"), "utf8")) as Record<string, string>;
    expect(stored.DEEPSEEK_API_KEY).toBe(CANARY);
  });

  it("accepts an env-var alias and stores under the canonical name", async () => {
    const cap = capture();
    try {
      expect(await runLogin(["--provider=GLM_API_KEY", `--key=${CANARY}`])).toBe(0);
    } finally {
      cap.restore();
    }
    const stored = JSON.parse(readFileSync(storePath("keys.json"), "utf8")) as Record<string, string>;
    expect(stored.ZAI_API_KEY).toBe(CANARY);
    expect(stored.GLM_API_KEY).toBeUndefined();
  });

  it("rejects an unknown provider and lists every registered id", async () => {
    const cap = capture();
    try {
      expect(await runLogin(["--provider=not-a-provider", `--key=${CANARY}`])).toBe(1);
    } finally {
      cap.restore();
    }
    expect(cap.text()).toContain("Unknown provider");
    for (const p of PROVIDERS) expect(cap.text()).toContain(p.id);
    expect(existsSync(storePath("keys.json"))).toBe(false);
  });
});

describe("keys get masks by default (GAP-28)", () => {
  beforeEach(() => {
    writeFileSync(storePath("keys.json"), JSON.stringify({ OPENAI_API_KEY: CANARY }));
  });

  it("prints only the masked value without --raw", async () => {
    const cap = capture();
    try {
      expect(await keysSubcommand.run(["get", "OPENAI_API_KEY"], { cwd: "." })).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.text()).toContain("sk-c…cdef");
    expect(cap.text()).not.toContain(CANARY);
    expect(cap.errText()).not.toContain("warning");
  });

  it("--raw prints the full value with a stderr warning", async () => {
    const cap = capture();
    try {
      expect(await keysSubcommand.run(["get", "OPENAI_API_KEY", "--raw"], { cwd: "." })).toBe(0);
    } finally {
      cap.restore();
    }
    expect(cap.text()).toContain(CANARY);
    expect(cap.errText()).toContain("warning");
  });
});

describe("logout clears every credential store (GAP-29)", () => {
  function seedStores(): void {
    writeFileSync(storePath("credentials.json"), JSON.stringify({ token: "canary-device-token" }));
    writeFileSync(storePath("keys.json"), JSON.stringify({ OPENAI_API_KEY: CANARY }));
    writeFileSync(storePath("keypool.json"), JSON.stringify({ OPENAI_API_KEY: [{ id: "x", value: CANARY }] }));
    writeFileSync(storePath("control-plane.json"), JSON.stringify({ url: "http://127.0.0.1:4100", token: "drg_canary" }));
    process.env.OPENAI_API_KEY = CANARY;
  }

  it("clears all stores, scrubs hydrated env, reports per store, exits 0", async () => {
    seedStores();
    const cap = capture();
    let code: number;
    try {
      code = await runLogout([]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    for (const name of ["credentials.json", "keys.json", "keypool.json", "control-plane.json"]) {
      expect(existsSync(storePath(name)), name).toBe(false);
      expect(cap.text()).toContain(name);
    }
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
  });

  it("exits non-zero and reports the failed store without hiding it", async () => {
    seedStores();
    rmSync(storePath("control-plane.json"), { force: true });
    mkdirSync(storePath("control-plane.json")); // a directory: unlink must fail
    const cap = capture();
    let code: number;
    try {
      code = await runLogout([]);
    } finally {
      cap.restore();
    }
    expect(code).toBe(1);
    expect(cap.text()).toContain("failed  control-plane.json");
    expect(existsSync(storePath("credentials.json"))).toBe(false);
    expect(existsSync(storePath("keys.json"))).toBe(false);
  });
});
