import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkRemediation,
  doctorSubcommand,
  doctorVerdict,
  renderDoctorHumanReport,
} from "../doctor.js";

const PROVIDER_ENV = [
  "NVIDIA_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
] as const;

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

const render = (
  checks: Parameters<typeof renderDoctorHumanReport>[0],
  options: Parameters<typeof renderDoctorHumanReport>[1] = {},
): string => renderDoctorHumanReport(checks, { configuredProviders: [], ...options });

const FIXTURE = [
  { name: "node", status: "pass" as const, detail: "v22.11.0" },
  {
    name: "disk-space",
    status: "fail" as const,
    detail: "only 10 MB free — need >= 100 MB",
  },
];

const FIXTURE_TEXT = `Not ready — Dirgha cannot run until the problems below are fixed.

  Model provider  No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>
  Policy gate     On
  Tools           Available
  Workspace       Not working — low disk space; free at least 100 MB under ~/.dirgha

Next: dirgha doctor
`;

const READY_CHECKS = [
  { name: "node", status: "pass" as const, detail: "v22.11.0" },
  { name: "git", status: "pass" as const, detail: "/work/project" },
  { name: "dirgha-home", status: "pass" as const, detail: "/home/u/.dirgha" },
  { name: "terminal", status: "pass" as const, detail: "linux · xterm-256color" },
  { name: "OpenRouter", status: "pass" as const, detail: "auth valid (200)" },
  { name: "Anthropic", status: "warn" as const, detail: "ANTHROPIC_API_KEY unset (skip auth check)" },
  { name: "OpenAI", status: "warn" as const, detail: "OPENAI_API_KEY unset (skip auth check)" },
  { name: "Google AI", status: "warn" as const, detail: "GEMINI_API_KEY unset (skip auth check)" },
  { name: "NVIDIA NIM", status: "warn" as const, detail: "NVIDIA_API_KEY unset (skip auth check)" },
  { name: "Ollama", status: "warn" as const, detail: "http://localhost:11434/api/tags not running" },
  { name: "llama.cpp", status: "warn" as const, detail: "http://localhost:8080/v1/models not running" },
  { name: "playwright", status: "pass" as const, detail: "installed" },
  { name: "lsp", status: "pass" as const, detail: "1 server(s): typescript" },
  { name: "cron", status: "pass" as const, detail: "no jobs scheduled yet" },
  { name: "sqlite-vec", status: "pass" as const, detail: "v0.1.6 loaded" },
  { name: "kb_chunks", status: "pass" as const, detail: "12 indexed (synced 2026-12-27T00:00:00.000Z)" },
  { name: "disk-space", status: "pass" as const, detail: "12345 MB free in /home/u/.dirgha" },
  { name: "session-store", status: "pass" as const, detail: "writable (/home/u/.dirgha/sessions)" },
  { name: "memory-store", status: "pass" as const, detail: "writable (/home/u/.dirgha/memory)" },
  { name: "api.dirgha.ai", status: "pass" as const, detail: "HEAD 200" },
  { name: "db-errors", status: "pass" as const, detail: "3 write(s), 0 failures" },
];

const READY_TEXT = `Ready — Dirgha is set up and you can start working.

  Model provider  OpenRouter connected
  Policy gate     On
  Tools           Available
  Workspace       Ready

Next: dirgha
`;

const WARNING_CHECKS = [
  ...READY_CHECKS.map((check) =>
    check.name === "OpenRouter"
      ? { name: "OpenRouter", status: "warn" as const, detail: "OPENROUTER_API_KEY unset (skip auth check)" }
      : check,
  ).map((check) =>
    check.name === "git"
      ? { name: "git", status: "warn" as const, detail: "cwd is not a git repo" }
      : check,
  ),
];

const WARNING_TEXT = `Ready, with 2 things to fix — Dirgha is installed, but 2 setup steps still need fixing.

  Model provider  No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>
  Policy gate     On
  Tools           Available
  Workspace       No git repository in this folder — run: git init

Next: dirgha keys set OPENROUTER_API_KEY <key>
`;

const NOT_READY_CHECKS = READY_CHECKS.map((check) =>
  check.name === "node"
    ? { name: "node", status: "fail" as const, detail: "v18.19.0 (need ≥ v20)" }
    : check,
);

const NOT_READY_TEXT = `Not ready — Dirgha cannot run until the problem below is fixed.

  Model provider  OpenRouter connected
  Policy gate     On
  Tools           Not working — Node 20 or later is required (install from nodejs.org)
  Workspace       Ready

Next: dirgha doctor
`;

describe("doctor human summary", () => {
  it("renders one verdict, four plain groups and the next command", () => {
    const text = render(FIXTURE);
    expect(text).toBe(FIXTURE_TEXT);
    expect(text.split("\n")[0]).toMatch(/^Not ready — /);
    expect(text).toContain("  Model provider  ");
    expect(text).toContain("  Policy gate     ");
    expect(text).toContain("  Tools           ");
    expect(text).toContain("  Workspace       ");
    expect(text).toContain("Next: dirgha doctor");
    expect(text).not.toContain("!");
  });

  it("ready state: verdict, four lines, no internal detail", () => {
    const text = render(READY_CHECKS);
    expect(text).toBe(READY_TEXT);
    for (const hidden of ["sqlite-vec", "kb_chunks", "db-errors", "api.dirgha.ai", "playwright", "lsp", "Ollama", "llama.cpp", "PASS", "WARN", "FAIL"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("warning state: counts the missing setup steps and names each fix", () => {
    const text = render(WARNING_CHECKS);
    expect(text).toBe(WARNING_TEXT);
    expect(text).toMatch(/^Ready, with 2 things to fix — /);
    expect(text).toContain("No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>");
    expect(text).toContain("No git repository in this folder — run: git init");
  });

  it("recognises a configured provider the extended probes do not cover", () => {
    const checks = READY_CHECKS.map((check) =>
      check.name === "OpenRouter"
        ? { name: "OpenRouter", status: "warn" as const, detail: "OPENROUTER_API_KEY unset (skip auth check)" }
        : check,
    );
    const text = render(checks, { configuredProviders: ["DeepSeek"] });
    expect(text).toBe(READY_TEXT.replace("OpenRouter connected", "DeepSeek connected"));
  });

  it("not-ready state: a gating failure is explicit and names the fix", () => {
    const text = render(NOT_READY_CHECKS);
    expect(text).toBe(NOT_READY_TEXT);
    expect(text).toMatch(/^Not ready — Dirgha cannot run until the problem below is fixed\./);
  });

  it("not-ready state: a missing policy gate module is reported and gates", () => {
    const text = render(READY_CHECKS, { gatePresent: false });
    expect(text).toContain("  Policy gate     Not working — run: npm install -g @dirgha/code\n");
    expect(text).toContain("Next: npm install -g @dirgha/code\n");
    expect(text.startsWith("Not ready — ")).toBe(true);
  });

  it("not-ready state: a failed stack check is reported under policy gate", () => {
    const checks = [
      ...READY_CHECKS,
      { name: "stack.content:lokahi", status: "fail" as const, detail: "digest mismatch" },
    ];
    const text = render(checks, { strict: true });
    expect(text).toMatch(/^Not ready — Dirgha cannot run until the problem below is fixed\./);
    expect(text).toContain("  Policy gate     Not working — run: dirgha doctor --strict --verbose\n");
    expect(text).toContain("Next: dirgha doctor --strict --verbose\n");
    expect(text).not.toContain("stack.content:lokahi");
    expect(render(checks, { strict: true, verbose: true })).toContain("stack.content:lokahi");
  });

  it("colours only the verdict, so a NO_COLOR reader gets the same bytes", () => {
    const colored = render(READY_CHECKS, { color: true });
    expect(colored).toMatch(/\u001b\[32mReady\u001b\[39m/);
    expect(stripAnsi(colored)).toBe(READY_TEXT);

    const warning = render(WARNING_CHECKS, { color: true });
    expect(warning).toMatch(/\u001b\[33mReady, with 2 things to fix\u001b\[39m/);
    expect(stripAnsi(warning)).toBe(WARNING_TEXT);

    const notReady = render(NOT_READY_CHECKS, { color: true });
    expect(notReady).toMatch(/\u001b\[31mNot ready\u001b\[39m/);
    expect(stripAnsi(notReady)).toBe(NOT_READY_TEXT);
  });

  it("--verbose shows every raw check and its detail", () => {
    const text = render(READY_CHECKS, { verbose: true });
    expect(text.startsWith(READY_TEXT)).toBe(true);
    expect(text).toContain("\nDetails\n");
    for (const check of READY_CHECKS) {
      expect(text).toContain(check.name);
      expect(text).toContain(check.detail);
    }
    expect(text).toContain("fix: ");
    expect(text.endsWith("Machine-readable report: dirgha doctor --json\n")).toBe(true);
  });

  it("reports a failing remote check as advisory, and gating under --strict", () => {
    const advisory = [
      { name: "node", status: "pass" as const, detail: "v22.11.0" },
      { name: "OpenRouter", status: "fail" as const, detail: "invalid API key (401)" },
    ];
    const relaxed = doctorVerdict(advisory, { strict: false });
    expect(relaxed.status).toBe("READY");
    expect(relaxed.exitCode).toBe(0);
    expect(relaxed.diagnosis).toContain("advisory");

    const strict = doctorVerdict(advisory, { strict: true });
    expect(strict.status).toBe("DEGRADED");
    expect(strict.exitCode).toBe(1);
    expect(strict.diagnosis).toContain("OpenRouter");

    const relaxedText = render(advisory, { strict: false });
    expect(relaxedText).toMatch(/^Ready, with 1 thing to fix — /);
    expect(relaxedText).toContain("OpenRouter key rejected — run: dirgha keys set OPENROUTER_API_KEY <key>");
    const strictText = render(advisory, { strict: true });
    expect(strictText).toMatch(/^Not ready — /);
  });

  it("is HEALTHY only when nothing warned, READY when a check is merely warn", () => {
    const allPass = [{ name: "node", status: "pass" as const, detail: "v22.11.0" }];
    expect(doctorVerdict(allPass).status).toBe("HEALTHY");
    expect(doctorVerdict(allPass).exitCode).toBe(0);

    const warned = [
      ...allPass,
      { name: "playwright", status: "warn" as const, detail: "not installed" },
    ];
    expect(doctorVerdict(warned).status).toBe("READY");
    expect(doctorVerdict(warned).exitCode).toBe(0);
    // Optional extras stay out of the default summary and appear with --verbose.
    expect(render(warned)).not.toContain("playwright");
    expect(render(warned, { verbose: true })).toContain("WARN");
  });

  it("keeps the exit code identical to the historical gate in every mode", () => {
    // The pre-change predicate, kept here as the contract the exit code must
    // never drift from: strict gates on any FAIL, otherwise local and stack
    // failures gate and remote/provider failures do not.
    const LOCAL = new Set(["node", "git", "disk-space", "session-store", "memory-store", "kb_chunks", "Ollama", "llama.cpp"]);
    const historical = (
      checks: ReadonlyArray<{ name: string; status: string }>,
      strict: boolean,
    ): 0 | 1 => {
      const failedAny = checks.some((c) => c.status === "fail");
      const failedLocal = checks.some((c) => c.status === "fail" && LOCAL.has(c.name));
      const failedStack = checks.some(
        (c) => c.status === "fail" && (c.name === "stack" || c.name.startsWith("stack.")),
      );
      return (strict ? failedAny : failedLocal || failedStack) ? 1 : 0;
    };
    const cases = [
      [{ name: "node", status: "pass" as const, detail: "" }],
      [{ name: "node", status: "fail" as const, detail: "" }],
      [{ name: "OpenRouter", status: "fail" as const, detail: "" }],
      [{ name: "stack", status: "fail" as const, detail: "" }],
      [{ name: "stack.policy", status: "fail" as const, detail: "" }],
      [{ name: "git", status: "warn" as const, detail: "" }],
      [
        { name: "node", status: "pass" as const, detail: "" },
        { name: "OpenRouter", status: "fail" as const, detail: "" },
        { name: "stack.lock", status: "fail" as const, detail: "" },
      ],
    ];
    for (const checks of cases) {
      for (const strict of [false, true]) {
        expect(doctorVerdict(checks, { strict }).exitCode).toBe(historical(checks, strict));
      }
    }
  });

  it("gives every non-passing check a remediation and none to a passing one", () => {
    const checks = [
      { name: "node", status: "pass" as const, detail: "" },
      { name: "disk-space", status: "fail" as const, detail: "" },
      { name: "OpenRouter", status: "warn" as const, detail: "" },
      { name: "stack.lock", status: "fail" as const, detail: "" },
    ];
    expect(checkRemediation(checks[0]!)).toBeUndefined();
    for (const check of checks.slice(1)) {
      expect(checkRemediation(check)).toBeTruthy();
    }
  });
});

describe("doctor human and JSON paths stay in step", () => {
  let directory: string;
  let savedEnv: Map<string, string | undefined>;

  beforeEach(async () => {
    savedEnv = new Map(PROVIDER_ENV.map((name) => [name, process.env[name]]));
    for (const name of PROVIDER_ENV) delete process.env[name];
    directory = await mkdtemp(join(tmpdir(), "dirgha-doctor-human-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const name of PROVIDER_ENV) {
      const value = savedEnv.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function capture(argv: string[]): Promise<{ code: number; text: string }> {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await doctorSubcommand.run(argv, { cwd: directory });
    vi.restoreAllMocks();
    return { code, text: chunks.join("") };
  }

  it("--json keeps one {name,status,detail} object per check and gains no fields", async () => {
    const { text } = await capture(["--json"]);
    const envelope = JSON.parse(text.trim()) as {
      ok: boolean;
      data: { checks: Array<Record<string, unknown>> };
    };
    expect(Object.keys(envelope)).toEqual(["ok", "data"]);
    expect(Object.keys(envelope.data)).toEqual(["checks"]);
    expect(envelope.data.checks.length).toBeGreaterThan(0);
    for (const check of envelope.data.checks) {
      expect(Object.keys(check)).toEqual(["name", "status", "detail"]);
    }
  });

  it("human output carries the same verdict and exit code as --json", async () => {
    const json = await capture(["--json"]);
    const checks = (
      JSON.parse(json.text.trim()) as { data: { checks: Array<{ name: string; status: string; detail: string }> } }
    ).data.checks;
    const human = await capture([]);

    expect(human.code).toBe(json.code);
    expect(human.text).toMatch(/^(Ready|Ready, with \d+ things? to fix|Not ready) — /);
    expect(human.text).not.toMatch(/^\s*\{/m);
    expect(human.text).toContain("  Model provider  ");
    expect(human.text).toContain("  Policy gate     ");
    expect(human.text).toContain("  Tools           ");
    expect(human.text).toContain("  Workspace       ");
    expect(human.text).toContain("Next: ");
    // Internal check names stay out of the default summary.
    expect(human.text).not.toContain("sqlite-vec");
    expect(human.text).not.toContain("kb_chunks");
    expect(human.text).not.toContain("db-errors");
    const verdict = doctorVerdict(checks as never, { strict: false });
    expect(human.code).toBe(verdict.exitCode);
  });

  it("--verbose carries every check name in order", async () => {
    const json = await capture(["--json"]);
    const checks = (
      JSON.parse(json.text.trim()) as { data: { checks: Array<{ name: string }> } }
    ).data.checks;
    const human = await capture(["--verbose"]);
    expect(human.text).toContain("\nDetails\n");
    let cursor = -1;
    for (const check of checks) {
      const at = human.text.indexOf(check.name, cursor + 1);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
  });
});
