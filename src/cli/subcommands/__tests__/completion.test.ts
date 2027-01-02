/**
 * `dirgha completion <bash|zsh|fish>` — script contents, generated verb
 * list, and usage errors. Stdout/stderr are captured in-process through
 * the same spy seam the doctor suite uses; no spawn or network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPLETION_MODELS,
  COMPLETION_VERBS,
  completionScript,
  completionSubcommand,
} from "../completion.js";
import { CLI_HELP } from "../../help-text.js";

async function capture(run: () => Promise<number>): Promise<{
  code: number;
  out: string;
  err: string;
}> {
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

describe("dirgha completion", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("completes representative verbs, generated from one list", () => {
    for (const verb of [
      "ask",
      "run",
      "chat",
      "doctor",
      "status",
      "models",
      "keys",
      "completion",
    ]) {
      expect(COMPLETION_VERBS, `verb ${verb}`).toContain(verb);
    }
    // No duplicates and a stable order.
    expect(new Set(COMPLETION_VERBS).size).toBe(COMPLETION_VERBS.length);
    expect([...COMPLETION_VERBS]).toEqual([...COMPLETION_VERBS].sort());
  });

  it("covers every verb named in the top-level help", () => {
    let inSection = false;
    for (const line of CLI_HELP.split("\n")) {
      if (line.trim() === "Subcommands:") {
        inSection = true;
        continue;
      }
      if (!inSection) continue;
      if (line.trim() === "Options:") break;
      if (line.trim() === "") continue;
      if (!line.startsWith("  ")) {
        // Group header, for example "Run: coding and automation".
        expect(line, `group header: ${line}`).toMatch(/^[A-Z][A-Za-z &]*:(?: .+)?$/);
        continue;
      }
      if (line.startsWith("   ")) continue;
      const first = line.trim().split(/\s+/)[0] ?? "";
      for (const token of first.split("/")) {
        if (/^[a-z][a-z0-9-]*$/.test(token)) {
          expect(COMPLETION_VERBS, `help verb ${token}`).toContain(token);
        }
      }
    }
  });

  it("aligns the cost command description and continuation", () => {
    const lines = CLI_HELP.split("\n");
    const command = lines.findIndex((line) =>
      line.startsWith("  cost [today|week|all|ledger] [--json]"),
    );
    expect(command).toBeGreaterThanOrEqual(0);
    expect(lines[command + 1]?.indexOf("Token spend")).toBeGreaterThan(0);
    expect(lines[command + 1]?.indexOf("Token spend")).toBe(
      lines[command + 2]?.indexOf("exports per-run/per-session"),
    );
  });

  it("bash script wires the dirgha completion function", async () => {
    const script = completionScript("bash");
    expect(script).toContain("_dirgha() {");
    expect(script).toContain("COMP_WORDS");
    expect(script).toContain("compgen -W");
    expect(script).toContain("complete -F _dirgha dirgha");
    expect(script).toContain(" ask ");
    expect(script).toContain(" chat ");

    const { code, out } = await capture(() =>
      completionSubcommand.run(["bash"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("complete -F _dirgha dirgha");
  });

  it("zsh script has the compdef header and registration", async () => {
    const script = completionScript("zsh");
    expect(script.startsWith("#compdef dirgha")).toBe(true);
    expect(script).toContain("_describe 'command' verbs");
    expect(script).toContain("compdef _dirgha dirgha");

    const { code, out } = await capture(() =>
      completionSubcommand.run(["zsh"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out.startsWith("#compdef dirgha")).toBe(true);
  });

  it("fish script registers complete -c dirgha", async () => {
    const script = completionScript("fish");
    expect(script).toContain("complete -c dirgha");
    expect(script).toContain("-a \"");

    const { code, out } = await capture(() =>
      completionSubcommand.run(["fish"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("complete -c dirgha");
  });

  it("completes model ids and aliases after -m/--model and models info|default", () => {
    expect(COMPLETION_MODELS).toContain("claude-sonnet-4-6");
    expect(COMPLETION_MODELS).toContain("moonshotai/kimi-k2.6");
    expect(COMPLETION_MODELS).toContain("sonnet");
    expect(new Set(COMPLETION_MODELS).size).toBe(COMPLETION_MODELS.length);

    for (const shell of ["bash", "zsh", "fish"] as const) {
      const script = completionScript(shell);
      expect(script, `${shell} model id`).toContain("claude-sonnet-4-6");
      expect(script, `${shell} alias`).toContain("sonnet");
    }

    const bash = completionScript("bash");
    expect(bash).toContain('"$prev" == "-m"');
    expect(bash).toContain('"$prev" == "--model"');
    expect(bash).toContain("--model=");
    expect(bash).toContain('"$prev" == "models"');
    expect(bash).toContain('"info" || "$prev" == "default"');

    const zsh = completionScript("zsh");
    expect(zsh).toContain('compadd -- "${models[@]}"');
    expect(zsh).toContain("--model=");

    const fish = completionScript("fish");
    expect(fish).toContain("-s m -l model");
    expect(fish).toContain("__fish_seen_subcommand_from info default");
  });

  it("--help prints usage and exits 0", async () => {
    const { code, out } = await capture(() =>
      completionSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("usage: dirgha completion <bash|zsh|fish>");
  });

  it("unknown shell is a usage error: exit 2 and usage on stderr", async () => {
    const { code, out, err } = await capture(() =>
      completionSubcommand.run(["powershell"], { cwd: process.cwd() }),
    );
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("usage: dirgha completion <bash|zsh|fish>");
  });

  it("missing shell is a usage error: exit 2", async () => {
    const { code, err } = await capture(() =>
      completionSubcommand.run([], { cwd: process.cwd() }),
    );
    expect(code).toBe(2);
    expect(err).toContain("usage: dirgha completion <bash|zsh|fish>");
  });
});
