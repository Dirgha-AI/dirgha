import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSubcommand } from "../index.js";
import {
  createScheduleReceiver,
  isLoopbackHost,
  parseSchedulesArgs,
  resolveScheduleReceiverSecret,
  scheduleReceiverHostError,
  schedulesSubcommand,
  verifyScheduleSignature,
  MAX_SCHEDULE_CAPTURE_BYTES,
  type ScheduleGate,
  type ScheduleReceiver,
} from "../schedules.js";

const SECRET = "test-schedule-secret";
const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "DIRGHA_LOKAHI_MODE",
  "DIRGHA_LOKAHI_MANIFEST",
  "DIRGHA_LOKAHI_PUBKEY",
  "DIRGHA_PROFILE",
  "DIRGHA_ORG_POLICY",
  "DIRGHA_SCHEDULE_EXECUTOR_SECRET",
  "DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE",
  "DIRGHA_TEST_SCHEDULE_SECRET",
] as const;

function captureStreams(): { out(): string; err(): string; restore(): void } {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  });
  return {
    out: () => outChunks.join(""),
    err: () => errChunks.join(""),
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

let home: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;
let receivers: ScheduleReceiver[];

function sign(rawBody: string, secret: string = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

function payloadBody(command: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    scheduleId: "sched-1",
    workspaceId: "ws-1",
    name: "test-schedule",
    cronExpr: "* * * * *",
    command,
    dueAt: "2026-12-07T00:00:00.000Z",
    ...overrides,
  });
}

interface PostResult {
  status: number;
  body: Record<string, unknown>;
}

async function post(
  baseUrl: string,
  rawBody: string,
  opts: { path?: string; secret?: string | null; method?: string } = {},
): Promise<PostResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secret = opts.secret === undefined ? SECRET : opts.secret;
  if (secret !== null) {
    headers["x-dirgha-schedule-signature"] = sign(rawBody, secret);
  }
  const res = await fetch(`${baseUrl}${opts.path ?? "/execute"}`, {
    method: opts.method ?? "POST",
    headers,
    body: opts.method === "GET" ? undefined : rawBody,
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { unparsed: text };
  }
  return { status: res.status, body };
}

/**
 * Marker script fixture. The receiver spawns whitespace-split with
 * `shell: false`, so the command must be a bare `node <script>` with a
 * space-free path (asserted, like the sibling tests' temp dirs).
 */
function markerFixture(base: string, body: (marker: string) => string) {
  const marker = join(cwd, `${base}-ran.txt`);
  const script = join(cwd, `${base}.mjs`);
  writeFileSync(script, body(marker), "utf8");
  expect(script).not.toContain(" ");
  return { marker, command: `node ${script}` };
}

function okFixture(base = "marker-ok") {
  return markerFixture(
    base,
    (marker) =>
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran\\n'); console.log('marker-ok');\n`,
  );
}

async function startReceiver(
  opts: { secret?: string | null; gate?: ScheduleGate } = {},
): Promise<{ baseUrl: string; advisories: string[]; port: number }> {
  const advisories: string[] = [];
  const receiver = createScheduleReceiver({
    cwd,
    secret: opts.secret === undefined ? SECRET : opts.secret,
    gate: opts.gate,
    onAdvisory: (msg) => advisories.push(msg),
  });
  receivers.push(receiver);
  const info = await receiver.listen(0, "127.0.0.1");
  return { baseUrl: `http://127.0.0.1:${info.port}`, advisories, port: info.port };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = mkdtempSync(join(tmpdir(), "dirgha-schedules-home-"));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-schedules-cwd-"));
  receivers = [];
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() on Windows
  // Deterministic allow for the real-gate tests: developer-profile off mode
  // (the gate-deny test overrides this with the browser enforce fixture).
  process.env.DIRGHA_LOKAHI_MODE = "off";
  for (const key of ENV_KEYS) {
    if (
      key !== "HOME" &&
      key !== "USERPROFILE" &&
      key !== "DIRGHA_LOKAHI_MODE"
    ) {
      delete process.env[key];
    }
  }
});

afterEach(async () => {
  for (const receiver of receivers) {
    await receiver.close().catch(() => undefined);
  }
  receivers = [];
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe("dirgha schedules subcommand (pure helpers)", () => {
  it("is registered", () => {
    expect(findSubcommand("schedules")?.name).toBe("schedules");
  });

  it("parses receive defaults and = forms", () => {
    expect(parseSchedulesArgs(["receive"])).toMatchObject({
      subcommand: "receive",
      port: 8787,
      json: false,
      secretEnvExplicit: false,
      help: false,
    });
    expect(parseSchedulesArgs(["receive"])).not.toHaveProperty("host");
    expect(
      parseSchedulesArgs(["receive", "--port=0", "--host=127.0.0.1", "--json"]),
    ).toMatchObject({ port: 0, host: "127.0.0.1", json: true });
    expect(
      parseSchedulesArgs(["receive", "--port", "9999", "--secret-env", "MY_SECRET"]),
    ).toMatchObject({ port: 9999, secretEnv: "MY_SECRET", secretEnvExplicit: true });
  });

  it("rejects usage errors (exit-2 class): missing/unknown subcommand, bad port, unknown flag, extra arg", () => {
    expect(parseSchedulesArgs([]).error).toContain("missing subcommand");
    expect(parseSchedulesArgs(["bogus"]).error).toContain('unknown subcommand "bogus"');
    expect(parseSchedulesArgs(["receive", "--port", "banana"]).error).toContain("--port must be");
    expect(parseSchedulesArgs(["receive", "--port", "70000"]).error).toContain("--port must be");
    expect(parseSchedulesArgs(["receive", "--port"]).error).toContain("--port requires a value");
    expect(parseSchedulesArgs(["receive", "--bogus"]).error).toContain("unknown option");
    expect(parseSchedulesArgs(["receive", "extra"]).error).toContain("unexpected argument");
    expect(parseSchedulesArgs(["receive", "--secret-env"]).error).toContain(
      "--secret-env requires a value",
    );
    expect(parseSchedulesArgs(["receive", "--secret-env", "9BAD"]).error).toContain(
      "--secret-env must be an env var name",
    );
  });

  it("--help wins over errors, parses the port, and binds nothing (exit 0, zero side effects)", async () => {
    // Binds-nothing is asserted at the parse level per the slice spec:
    // help short-circuits before any listen (hooks precedent — help wins
    // before flag parsing), and the port flag parses on its own.
    expect(parseSchedulesArgs(["receive", "--port", "0"]).port).toBe(0);
    const parsed = parseSchedulesArgs(["receive", "--port", "0", "--help"]);
    expect(parsed.help).toBe(true);

    const cap = captureStreams();
    const code = await schedulesSubcommand.run(["receive", "--help"], { cwd });
    const codeTop = await schedulesSubcommand.run(["--help"], { cwd });
    cap.restore();

    expect(code).toBe(0);
    expect(codeTop).toBe(0);
    expect(cap.out()).toContain("dirgha schedules receive");
    expect(cap.out()).toContain("--port");
    expect(cap.out()).toContain("DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE");
    expect(cap.out()).toContain("approval-required");
    expect(cap.out()).toContain("ran and exited non-zero is still 200");
    expect(cap.err()).toBe("");
    // Zero side effects: nothing written into cwd (no bind artifacts/config).
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("loopback detection and the non-loopback refusal (+ explicit opt-in env)", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.20")).toBe(false);

    expect(scheduleReceiverHostError("127.0.0.1", {})).toBeNull();
    expect(scheduleReceiverHostError("0.0.0.0", {})).toContain(
      "DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE",
    );
    expect(
      scheduleReceiverHostError("0.0.0.0", { DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE: "1" }),
    ).toBeNull();
    // Only the exact "1" opts in.
    expect(
      scheduleReceiverHostError("0.0.0.0", { DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE: "yes" }),
    ).not.toBeNull();
  });

  it("CLI refuses a non-loopback --host with exit 1 before binding", async () => {
    const cap = captureStreams();
    const code = await schedulesSubcommand.run(
      ["receive", "--host", "0.0.0.0", "--port", "0"],
      { cwd },
    );
    cap.restore();
    expect(code).toBe(1);
    expect(cap.err()).toContain("DIRGHA_SCHEDULE_RECEIVER_ALLOW_REMOTE");
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("secret resolution: explicit-but-unset fails closed; default-unset is unsigned; values are trimmed", () => {
    expect(resolveScheduleReceiverSecret("MY_SECRET", true, {})).toMatchObject({
      secret: null,
    });
    expect(resolveScheduleReceiverSecret("MY_SECRET", true, {}).error).toContain("MY_SECRET");
    expect(resolveScheduleReceiverSecret("MY_SECRET", true, { MY_SECRET: "  " }).error).toContain(
      "refusing to start unsigned",
    );
    expect(resolveScheduleReceiverSecret("MY_SECRET", false, {})).toEqual({ secret: null });
    expect(resolveScheduleReceiverSecret("MY_SECRET", false, { MY_SECRET: "  s3cret  " })).toEqual({
      secret: "s3cret",
    });
    expect(resolveScheduleReceiverSecret("MY_SECRET", true, { MY_SECRET: "s3cret" })).toEqual({
      secret: "s3cret",
    });
  });

  it("signature verification is exact-bytes HMAC: valid passes, tampered/missing/malformed fail", () => {
    const body = Buffer.from(payloadBody("node x.mjs"), "utf8");
    const good = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
    expect(verifyScheduleSignature(SECRET, body, good)).toBe(true);
    expect(
      verifyScheduleSignature(SECRET, Buffer.from(`${body.toString("utf8")} `, "utf8"), good),
    ).toBe(false);
    expect(verifyScheduleSignature("wrong-secret", body, good)).toBe(false);
    expect(verifyScheduleSignature(SECRET, body, undefined)).toBe(false);
    expect(verifyScheduleSignature(SECRET, body, "sha256=nothex")).toBe(false);
    expect(verifyScheduleSignature(SECRET, body, good.slice(7))).toBe(false);
  });
});

describe("dirgha schedules receive (real HTTP on loopback, port 0)", () => {
  it("valid signed request runs the marker command: 200 ran + marker + stdout", async () => {
    const { marker, command } = okFixture();
    const { baseUrl, advisories } = await startReceiver();

    const res = await post(baseUrl, payloadBody(command));

    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      "exitCode",
      "outcome",
      "stderr",
      "stdout",
      "truncated",
    ]);
    expect(res.body.outcome).toBe("ran");
    expect(res.body.exitCode).toBe(0);
    expect(res.body.stdout).toContain("marker-ok");
    expect(res.body.stderr).toBe("");
    expect(res.body.truncated).toBe(false);
    expect(existsSync(marker)).toBe(true);
    // Off mode: shell exec always requiresApproval in the default engine,
    // so the receiver proceeds with the loud browser-precedent note.
    expect(advisories.join("")).toContain("would require approval");
  });

  it("accepts POST on / as well as /execute (ticker URL used as-is)", async () => {
    const { marker, command } = okFixture();
    const { baseUrl } = await startReceiver();

    const root = await post(baseUrl, payloadBody(command), { path: "/" });
    const exec = await post(baseUrl, payloadBody(command), { path: "/execute" });

    expect(root.status).toBe(200);
    expect(exec.status).toBe(200);
    expect(existsSync(marker)).toBe(true);
  });

  it("bad signature -> 401 and nothing runs; missing signature -> 401", async () => {
    const a = okFixture("marker-badsig");
    const b = okFixture("marker-nosig");
    const { baseUrl } = await startReceiver();

    const wrong = await post(baseUrl, payloadBody(a.command), { secret: "wrong-secret" });
    const missing = await post(baseUrl, payloadBody(b.command), { secret: null });

    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: "invalid schedule signature" });
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ error: "invalid schedule signature" });
    expect(existsSync(a.marker)).toBe(false);
    expect(existsSync(b.marker)).toBe(false);
  });

  it("gate deny (browser enforce fixture: enforce + missing manifest) -> 403 denied, nothing runs", async () => {
    // Same deterministic fixture as the browser gate tests: enforce mode
    // plus a missing Lokahi manifest denies via
    // createRuntimePermissionEngine.checkCall (shell/exec intent here).
    process.env.DIRGHA_LOKAHI_MODE = "enforce";
    process.env.DIRGHA_LOKAHI_MANIFEST = join(cwd, "missing-manifest.json");
    const { marker, command } = okFixture("marker-denied");
    const { baseUrl } = await startReceiver();

    const res = await post(baseUrl, payloadBody(command));

    expect(res.status).toBe(403);
    expect(res.body.outcome).toBe("denied");
    expect(String(res.body.reason)).toContain("lokahi_manifest_missing");
    expect(existsSync(marker)).toBe(false);
  });

  it("enforce-mode approval-required -> 403 approval-required, nothing runs (non-interactive receiver)", async () => {
    const { marker, command } = okFixture("marker-approval");
    const { baseUrl } = await startReceiver({
      gate: async () => ({
        allowed: true,
        requiresApproval: true,
        enforce: true,
        reason: "escalate (test)",
      }),
    });

    const res = await post(baseUrl, payloadBody(command));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ outcome: "approval-required", reason: "escalate (test)" });
    expect(existsSync(marker)).toBe(false);
  });

  it("advisory approval-required proceeds with the stderr note (browser precedent)", async () => {
    const { marker, command } = okFixture("marker-advisory");
    const { baseUrl, advisories } = await startReceiver({
      gate: async () => ({
        allowed: true,
        requiresApproval: true,
        enforce: false,
        reason: "escalate (test)",
      }),
    });

    const res = await post(baseUrl, payloadBody(command));

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("ran");
    expect(existsSync(marker)).toBe(true);
    expect(advisories.join("")).toContain("would require approval");
  });

  it("malformed JSON -> 400; valid JSON with bad shape -> 400", async () => {
    const { baseUrl } = await startReceiver();

    const malformed = await post(baseUrl, "this is not json{");
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ error: "malformed JSON body" });

    const noCommand = await post(
      baseUrl,
      JSON.stringify({ scheduleId: "sched-1", workspaceId: "ws-1" }),
    );
    expect(noCommand.status).toBe(400);
    expect(String(noCommand.body.error)).toContain("payload.command");

    const noSchedule = await post(baseUrl, payloadBody("node x.mjs", { scheduleId: "" }));
    expect(noSchedule.status).toBe(400);
    expect(String(noSchedule.body.error)).toContain("payload.scheduleId");
  });

  it("oversized body -> 413 and nothing runs", async () => {
    const { marker, command } = okFixture("marker-oversized");
    const { baseUrl } = await startReceiver();
    const big = payloadBody(`${command} ${"x".repeat(70 * 1024)}`);

    const res = await post(baseUrl, big);

    expect(res.status).toBe(413);
    expect(String(res.body.error)).toContain("exceeds");
    expect(existsSync(marker)).toBe(false);
  });

  it("busy: a concurrent POST while a command runs -> 409, first still completes", async () => {
    const slowStarted = join(cwd, "slow-started.txt");
    const slow = markerFixture(
      "slow",
      (marker) =>
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(slowStarted)}, 'started\\n'); await new Promise((r) => setTimeout(r, 1500)); writeFileSync(${JSON.stringify(marker)}, 'done\\n'); console.log('slow-done');\n`,
    );
    const fast = okFixture("marker-fast");
    const { baseUrl } = await startReceiver();

    const first = post(baseUrl, payloadBody(slow.command));
    first.catch(() => undefined); // awaited below; guard early failure
    // Wait until the slow command is actually running (started marker),
    // so the second POST provably overlaps execution — not startup.
    const deadline = Date.now() + 10_000;
    while (!existsSync(slowStarted)) {
      if (Date.now() > deadline) throw new Error("slow command never started");
      await new Promise((r) => setTimeout(r, 25));
    }

    const second = await post(baseUrl, payloadBody(fast.command));
    expect(second.status).toBe(409);
    expect(String(second.body.error)).toContain("busy");
    expect(existsSync(fast.marker)).toBe(false);

    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.stdout).toContain("slow-done");
    expect(existsSync(slow.marker)).toBe(true);
    expect(existsSync(fast.marker)).toBe(false);
  }, 20_000);

  it("nonzero-exit command -> still 200 with exitCode (completed dispatch contract)", async () => {
    const failing = markerFixture(
      "failing",
      (marker) =>
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran\\n'); console.log('about to fail'); process.exit(3);\n`,
    );
    const { baseUrl } = await startReceiver();

    const res = await post(baseUrl, payloadBody(failing.command));

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("ran");
    expect(res.body.exitCode).toBe(3);
    expect(res.body.stdout).toContain("about to fail");
    expect(existsSync(failing.marker)).toBe(true);
  });

  it("stdout capture is capped at 8KiB with truncated:true", async () => {
    const loud = markerFixture("loud", () => `console.log('x'.repeat(9000));\n`);
    const { baseUrl } = await startReceiver();

    const res = await post(baseUrl, payloadBody(loud.command));

    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(String(res.body.stdout).length).toBe(MAX_SCHEDULE_CAPTURE_BYTES);
  });

  it("unknown path -> 404 JSON; non-POST -> 405 JSON", async () => {
    const { baseUrl } = await startReceiver();

    const notFound = await post(baseUrl, payloadBody("node x.mjs"), { path: "/nope" });
    expect(notFound.status).toBe(404);
    expect(String(notFound.body.error)).toContain("not found");

    const wrongMethod = await post(baseUrl, "", { method: "GET" });
    expect(wrongMethod.status).toBe(405);
    expect(String(wrongMethod.body.error)).toContain("method not allowed");
  });

  it("CLI startup on a port already in use fails with exit 1", async () => {
    const { port } = await startReceiver();
    process.env.DIRGHA_SCHEDULE_EXECUTOR_SECRET = SECRET;

    const cap = captureStreams();
    const code = await schedulesSubcommand.run(
      ["receive", "--port", String(port), "--host", "127.0.0.1"],
      { cwd },
    );
    cap.restore();

    expect(code).toBe(1);
    expect(cap.err()).toContain("failed to start");
  });
});
