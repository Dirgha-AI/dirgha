/**
 * `src/cli/json.ts` envelope contract + the four migrated verbs' wire
 * shape. The migrated verbs (status, doctor --json, models list/info,
 * keys list) are exercised through their own exported subcommand objects
 * with stdout/stderr captured in-process; hermetic HOME (setup file) keeps
 * config/token/store reads off the real ~/.dirgha.
 *
 * Streaming ask/chat `--json` NDJSON is deliberately NOT exercised here:
 * this change does not touch the one-shot path in `main.ts` or
 * `ask.ts`/`chat.ts`, and no network flow is duplicated.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitJson, fail, isJsonFlag, ok } from "./json.js";
import { statusSubcommand } from "./subcommands/status.js";
import { doctorSubcommand } from "./subcommands/doctor.js";
import { modelsSubcommand } from "./subcommands/models.js";
import { keysSubcommand } from "./subcommands/keys.js";
import { PRICES } from "../intelligence/prices.js";

interface Capture {
  code: number;
  out: string;
  err: string;
}

async function capture(run: () => Promise<number>): Promise<Capture> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      outChunks.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk));
      return true;
    });
  try {
    const code = await run();
    return { code, out: outChunks.join(""), err: errChunks.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

/** Parse output that must be exactly one JSON line. */
function parseSingleLine(out: string): Record<string, any> {
  const lines = out.split("\n").filter((line) => line.trim() !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!);
}

describe("json envelope", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ok() is {ok:true,data} with stable key order", () => {
    const value = ok({ a: 1 });
    expect(Object.keys(value)).toEqual(["ok", "data"]);
    expect(JSON.stringify(value)).toBe('{"ok":true,"data":{"a":1}}');
  });

  it("fail() is {ok:false,error:{code,message,hint?}} with stable key order", () => {
    const withoutHint = fail("NOT_FOUND", "missing");
    expect(Object.keys(withoutHint)).toEqual(["ok", "error"]);
    expect(Object.keys(withoutHint.error)).toEqual(["code", "message"]);
    expect(JSON.stringify(withoutHint)).toBe(
      '{"ok":false,"error":{"code":"NOT_FOUND","message":"missing"}}',
    );

    const withHint = fail("INVALID_ARGUMENT", "bad input", "try --help");
    expect(Object.keys(withHint.error)).toEqual(["code", "message", "hint"]);
    expect(JSON.stringify(withHint)).toBe(
      '{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"bad input","hint":"try --help"}}',
    );
  });

  it("emitJson() writes exactly one JSON line to stdout", async () => {
    const { out } = await capture(async () => {
      emitJson(ok([1, 2]));
      return 0;
    });
    expect(out).toBe('{"ok":true,"data":[1,2]}\n');
  });

  it("isJsonFlag() detects only the bare --json token", () => {
    expect(isJsonFlag(["--json"])).toBe(true);
    expect(isJsonFlag(["list", "--json"])).toBe(true);
    expect(isJsonFlag(["list"])).toBe(false);
    expect(isJsonFlag(["--json=true"])).toBe(false);
    expect(isJsonFlag([])).toBe(false);
  });
});

describe("migrated verbs emit ok/data envelopes", () => {
  it("status --json wraps the previous payload fields in data", async () => {
    const { code, out } = await capture(() =>
      statusSubcommand.run(["--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const env = parseSingleLine(out);
    expect(env.ok).toBe(true);
    expect(env.data.loggedIn).toBe(false);
    expect(typeof env.data.model).toBe("string");
    expect(typeof env.data.maxTurns).toBe("number");
    expect(typeof env.data.sessions).toBe("number");
    expect(env.data.providers).toMatchObject({
      anthropic: expect.any(Boolean),
      openrouter: expect.any(Boolean),
    });
    expect(Object.keys(env)).toEqual(["ok", "data"]);
  });

  it("status keeps the human table when stdout is a TTY and --json is absent", async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    try {
      const { code, out } = await capture(() =>
        statusSubcommand.run([], { cwd: process.cwd() }),
      );
      expect(code).toBe(0);
      expect(out).toContain("Dirgha status");
      expect(out).not.toContain('"ok":true');
    } finally {
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as any).isTTY;
    }
  });

  it(
    "doctor --json emits one envelope line with data.checks",
    { timeout: 60_000 },
    async () => {
      const { code, out } = await capture(() =>
        doctorSubcommand.run(["--json"], { cwd: process.cwd() }),
      );
      // Exit code still means degraded-or-not, independent of --json.
      expect(code === 0 || code === 1).toBe(true);
      const env = parseSingleLine(out);
      expect(env.ok).toBe(true);
      expect(Array.isArray(env.data.checks)).toBe(true);
      expect(env.data.checks.length).toBeGreaterThan(0);
      for (const check of env.data.checks) {
        expect(Object.keys(check).sort()).toEqual(["detail", "name", "status"]);
      }
      expect(env.data.checks.some((c: any) => c.name === "node")).toBe(true);
    },
  );

  it("models list --json wraps the catalogue in data", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const env = parseSingleLine(out);
    expect(env.ok).toBe(true);
    expect(env.data).toHaveLength(PRICES.length);
    expect(env.data[0]).toMatchObject(
      expect.objectContaining({ model: expect.any(String) }),
    );
  });

  it("models list without --json stays human-readable", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("Model catalogue");
    expect(out.trimStart().startsWith("{")).toBe(false);
  });

  it("models info <id> --json returns structured pricing data", async () => {
    const known = PRICES[0]!.model;
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", known, "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const env = parseSingleLine(out);
    expect(env.ok).toBe(true);
    expect(env.data).toHaveLength(1);
    expect(env.data[0]).toMatchObject({
      model: known,
      provider: expect.any(String),
      inputPerM: expect.any(Number),
      outputPerM: expect.any(Number),
      contextWindow: expect.any(Number),
      configured: expect.any(Boolean),
    });
  });

  it("models info <unknown> --json fails with NOT_FOUND and keeps exit 1", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "no-such-model-xyz", "--json"], {
        cwd: process.cwd(),
      }),
    );
    expect(code).toBe(1);
    const env = parseSingleLine(out);
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("NOT_FOUND");
    expect(env.error.message).toContain("no-such-model-xyz");
    expect(typeof env.error.hint).toBe("string");
  });

  it("models info without an id --json fails with INVALID_ARGUMENT and keeps exit 1", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(1);
    const env = parseSingleLine(out);
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("INVALID_ARGUMENT");
  });

  it("keys list --json wraps structured masked entries in data", async () => {
    const { code, out } = await capture(() =>
      keysSubcommand.run(["list", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const env = parseSingleLine(out);
    expect(env.ok).toBe(true);
    expect(Array.isArray(env.data.keys)).toBe(true);
    expect(env.data.keys.length).toBeGreaterThan(0);
    for (const entry of env.data.keys) {
      expect(typeof entry.env).toBe("string");
      expect(["pool", "stored", "env", "unset"]).toContain(entry.source);
      expect(typeof entry.poolCount).toBe("number");
      expect(entry.masked === null || typeof entry.masked === "string").toBe(
        true,
      );
      if (entry.source === "unset") expect(entry.masked).toBeNull();
    }
    expect(typeof env.data.legacy).toBe("string");
    expect(typeof env.data.pool).toBe("string");
  });

  it("keys list without --json stays the human table", async () => {
    const { code, out } = await capture(() =>
      keysSubcommand.run(["list"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("BYOK keys");
    expect(out.trimStart().startsWith("{")).toBe(false);
  });
});
