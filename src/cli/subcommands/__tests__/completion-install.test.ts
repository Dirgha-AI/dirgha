import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const installScript = join(repoRoot, "scripts", "install-completions.sh");
const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeStub(): string {
  const dir = tempDir("dirgha-stub-");
  const bin = join(dir, "dirgha");
  writeFileSync(
    bin,
    [
      "#!/usr/bin/env bash",
      'if [ "$1" != "completion" ]; then exit 64; fi',
      'case "$2" in',
      '  bash) echo "# bash completion stub for dirgha" ;;',
      '  zsh) echo "#compdef dirgha"; echo "# zsh completion stub" ;;',
      '  fish) echo "# fish completion stub for dirgha" ;;',
      "  *) exit 65 ;;",
      "esac",
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(bin, 0o755);
  return bin;
}

function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extra };
  delete env.XDG_DATA_HOME;
  delete env.XDG_CONFIG_HOME;
  delete env.DIRGHA_BIN;
  return env;
}

function runScript(
  args: string[],
  home: string,
  extraEnv: Record<string, string> = {},
) {
  return spawnSync("bash", [installScript, ...args], {
    encoding: "utf8",
    timeout: 15_000,
    env: cleanEnv(home, extraEnv),
  });
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("scripts/install-completions.sh", () => {
  it("installs bash, zsh, and fish completions into the standard user paths", () => {
    const home = tempDir("dirgha-home-");
    const stub = makeStub();
    const result = runScript(
      ["bash", "zsh", "fish", "--home", home, "--bin", stub],
      home,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("installed bash completion:");
    expect(result.stdout).toContain("installed zsh completion:");
    expect(result.stdout).toContain("installed fish completion:");

    const bashDest = join(
      home,
      ".local/share/bash-completion/completions/dirgha",
    );
    const zshDest = join(home, ".zsh/completions/_dirgha");
    const fishDest = join(home, ".config/fish/completions/dirgha.fish");
    expect(readFileSync(bashDest, "utf8")).toContain("bash completion stub");
    expect(readFileSync(zshDest, "utf8")).toContain("#compdef dirgha");
    expect(readFileSync(fishDest, "utf8")).toContain("fish completion stub");

    // Idempotent re-run overwrites cleanly and leaves no temp files behind.
    const again = runScript(
      ["bash", "zsh", "fish", "--home", home, "--bin", stub],
      home,
    );
    expect(again.status, again.stderr).toBe(0);
    expect(readFileSync(bashDest, "utf8")).toContain("bash completion stub");
  });

  it("detects the shell from $SHELL when no shell argument is given", () => {
    const home = tempDir("dirgha-home-");
    const stub = makeStub();
    const result = runScript(["--home", home, "--bin", stub], home, {
      SHELL: "/bin/zsh",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(home, ".zsh/completions/_dirgha"))).toBe(true);
    expect(
      existsSync(join(home, ".local/share/bash-completion/completions/dirgha")),
    ).toBe(false);
  });

  it("prints usage for --help and fails when the generator fails", () => {
    const home = tempDir("dirgha-home-");
    const help = runScript(["--help"], home);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("usage: install-completions.sh");

    const stub = makeStub();
    const bad = runScript(
      ["fish", "--home", home, "--bin", "/nonexistent/dirgha"],
      home,
    );
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("failed to generate fish completion");
    expect(existsSync(join(home, ".config/fish/completions/dirgha.fish"))).toBe(
      false,
    );
    // A valid stub still works after the failed attempt.
    expect(runScript(["fish", "--home", home, "--bin", stub], home).status).toBe(0);
  });

  it("rejects unknown arguments with exit 2", () => {
    const home = tempDir("dirgha-home-");
    const result = runScript(["--bogus"], home);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown argument");
  });
});
