/**
 * T-74: the shell-enabled child_process surface is a fixed, reviewed budget.
 *
 * Every remaining `shell: true` / `shell: isWin` exists for one of two
 * reasons:
 *
 *   1. The Windows npm shim (`npm.cmd`) cannot be spawned without a shell on
 *      Node >= 18.20.2 (CVE-2024-27980). The binary is chosen by the code and
 *      the arguments are literals or come from a static template registry.
 *   2. `dirgha verify --accept` is a shell expression supplied by the
 *      developer running the command, who already has a shell in that cwd.
 *   3. `automations` runs an explicit command configured by the local operator;
 *      untrusted event payloads never become part of the command string.
 *   4. `eval/verifier.ts` runs the acceptance/test command of an eval suite
 *      or benchmark record, which is trusted shell input from the suite
 *      author (see its trust-boundary doc comment) and never model output.
 *
 * This test fails when a new file starts using a shell, when the conditional
 * Windows shell becomes unconditional, or when the scaffold/update constants
 * stop being shell-inert. It cannot prove the code is safe; it proves the
 * surface did not grow without a decision.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { TEMPLATES } from "../cli/subcommands/scaffold.js";
import { PKG } from "../cli/subcommands/update.js";

const srcRoot = join(process.cwd(), "src");

/** Every source file that may pass a shell option, and the only value it may use. */
const ALLOWED_SHELL_SITES = new Map<string, string>([
  ["cli/subcommands/desktop.ts", "isWin"],
  ["cli/subcommands/scaffold.ts", "isWin"],
  ["cli/subcommands/update.ts", "isWin"],
  ["cli/subcommands/verify.ts", "true"],
  ["automations/runner.ts", "true"],
  ["eval/verifier.ts", "true"],
  ["skills/install-npm.ts", "isWin"],
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...walk(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Remove comments so prose about `shell: true` is not mistaken for code. */
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function shellSites(): Array<{ file: string; value: string }> {
  const sites: Array<{ file: string; value: string }> = [];
  for (const file of walk(srcRoot)) {
    const code = stripComments(readFileSync(file, "utf8"));
    for (const match of code.matchAll(/shell:\s*(?!false\b)([A-Za-z0-9_.]+)/g)) {
      sites.push({
        file: relative(srcRoot, file).split(sep).join("/"),
        value: match[1] ?? "",
      });
    }
  }
  return sites;
}

describe("T-74 child_process shell budget", () => {
  it("only the reviewed files enable a shell", () => {
    const sites = shellSites();
    expect(sites.length).toBeGreaterThan(0);

    for (const site of sites) {
      expect(
        ALLOWED_SHELL_SITES.has(site.file),
        `${site.file} uses shell: ${site.value} but is not in the reviewed allow-list`,
      ).toBe(true);
    }
  });

  it("the resolved shell value matches the reviewed verdict", () => {
    for (const site of shellSites()) {
      expect(site.value, `${site.file} must keep its reviewed shell value`).toBe(
        ALLOWED_SHELL_SITES.get(site.file),
      );
    }
  });

  it("every allow-listed file is still present and carries its T-74 verdict", () => {
    const seen = new Set(shellSites().map((s) => s.file));
    for (const file of ALLOWED_SHELL_SITES.keys()) {
      expect(seen.has(file), `${file} no longer uses a shell; update this budget`).toBe(true);
      const raw = readFileSync(join(srcRoot, file), "utf8");
      expect(raw, `${file} must document why the shell is accepted`).toContain("T-74");
    }
  });

  it("only reviewed trusted-command sites may use an unconditional shell", () => {
    const unconditional = shellSites()
      .filter((s) => s.value === "true")
      .map((s) => s.file)
      .sort();
    expect(unconditional).toEqual(["automations/runner.ts", "cli/subcommands/verify.ts", "eval/verifier.ts"]);

    const verify = readFileSync(join(srcRoot, "cli/subcommands/verify.ts"), "utf8");
    expect(verify).toMatch(/spawn\(cmd,\s*\{\s*shell:\s*true/);

    const evalVerifier = readFileSync(join(srcRoot, "eval/verifier.ts"), "utf8");
    expect(evalVerifier).toMatch(/spawn\(command,\s*\{\s*[\s\S]{0,400}?shell:\s*true/);
  });

  it("the npm shim sites select the binary rather than receiving it", () => {
    for (const file of ["cli/subcommands/scaffold.ts", "cli/subcommands/update.ts", "skills/install-npm.ts"]) {
      const source = readFileSync(join(srcRoot, file), "utf8");
      expect(source, `${file} must derive npm.cmd from the platform`).toMatch(
        /const npmBin = isWin \? ["']npm\.cmd["'] : ["']npm["']/,
      );
      const shellCalls = source.match(/(?:spawnSync|execFileSync|execFile)\([^;]*shell:\s*isWin[^;]*/g) ?? [];
      expect(shellCalls.length).toBeGreaterThan(0);
      for (const call of shellCalls) {
        // The argv is a literal array or a static registry's array. A
        // template literal is allowed only for the pinned PKG constant.
        const templates = call.match(/`[^`]*`/g) ?? [];
        for (const template of templates) {
          expect(template).toBe("`${PKG}@latest`");
        }
      }
    }
  });
});

describe("T-74 constant-bounded values", () => {
  it("scaffold install and dev commands are shell-inert", () => {
    expect(TEMPLATES.length).toBeGreaterThan(0);
    for (const template of TEMPLATES) {
      expect(template.id).toMatch(/^[a-z0-9-]+$/);
      expect(template.devCommand).toMatch(/^npm run [a-z0-9:-]+$/);
      expect(template.installCommand[0]).toBe("install");
      for (const arg of template.installCommand) {
        expect(arg, `${template.id}: ${arg}`).toMatch(/^[a-z0-9@._:=-]+$/);
      }
    }
  });

  it("the self-update package name cannot alter the command", () => {
    expect(PKG).toMatch(/^@[a-z0-9-]+\/[a-z0-9-]+$/);
  });
});
