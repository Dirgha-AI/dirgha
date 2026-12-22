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

const FIXTURE = [
  { name: "node", status: "pass" as const, detail: "v22.11.0" },
  {
    name: "disk-space",
    status: "fail" as const,
    detail: "only 10 MB free — need >= 100 MB",
  },
];

const FIXTURE_TEXT = `Dirgha doctor

  STATUS     DEGRADED
  DIAGNOSIS  Failed check(s): disk-space. Fix each FAIL below, then re-run: dirgha doctor

  CHECKS
    PASS  node        v22.11.0
    FAIL  disk-space  only 10 MB free — need >= 100 MB
                      fix: Free at least 100 MB under ~/.dirgha, then: dirgha doctor

  NEXT STEPS
    1. Fix the FAIL check above, then re-run: dirgha doctor
    2. Run the offline proof with no build step: dirgha demo

  Machine-readable report: dirgha doctor --json
`;

describe("doctor human summary", () => {
  it("renders the launcher contract: STATUS, DIAGNOSIS, CHECKS with fix, NEXT STEPS", () => {
    const text = renderDoctorHumanReport(FIXTURE);
    expect(text).toBe(FIXTURE_TEXT);
    expect(text.match(/^  STATUS {5}/m)).not.toBeNull();
    expect(text.match(/^  DIAGNOSIS {2}/m)).not.toBeNull();
    expect(text.match(/^  CHECKS$/m)).not.toBeNull();
    expect(text.match(/^  NEXT STEPS$/m)).not.toBeNull();
    expect(text.endsWith("  Machine-readable report: dirgha doctor --json\n")).toBe(true);
  });

  it("colours only the status tokens, so a NO_COLOR reader gets the same bytes", () => {
    const colored = renderDoctorHumanReport(FIXTURE, { color: true });
    expect(colored).toMatch(/\u001b\[3[123]m/);
    expect(stripAnsi(colored)).toBe(FIXTURE_TEXT);
  });

  it("marks every check, adds fix only for non-pass, and never prints undefined", () => {
    const text = renderDoctorHumanReport(FIXTURE);
    for (const check of FIXTURE) {
      expect(text).toContain(check.name);
      expect(text).toContain(check.detail);
    }
    expect(text).toContain("PASS");
    expect(text).toContain("FAIL");
    expect(text.match(/fix:/g)).toHaveLength(1);
    expect(text).not.toContain("fix: undefined");
    expect(text).not.toMatch(/latency|µs|\d+\.\d{3}\s*ms/);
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
    expect(renderDoctorHumanReport(warned)).toContain("WARN");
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

  it("human output carries the same checks, in the same order, and the same exit code", async () => {
    const json = await capture(["--json"]);
    const checks = (
      JSON.parse(json.text.trim()) as { data: { checks: Array<{ name: string; status: string }> } }
    ).data.checks;
    const human = await capture([]);

    expect(human.code).toBe(json.code);
    expect(human.text.startsWith("Dirgha doctor\n")).toBe(true);
    expect(human.text).not.toMatch(/^\s*\{/m);
    let cursor = -1;
    for (const check of checks) {
      const at = human.text.indexOf(check.name, cursor + 1);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
    const verdict = doctorVerdict(checks as never, { strict: false });
    expect(human.text).toContain(`STATUS     ${verdict.status}`);
    expect(human.code).toBe(verdict.exitCode);
  });
});
