/**
 * Temporary git fixture helpers for AV12 release planner tests.
 */

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface FixtureRepo {
  readonly path: string;
  git(args: string[]): string;
  write(relativePath: string, content: string): Promise<void>;
  commit(message: string): void;
  tag(name: string, message?: string): void;
  tags(): string[];
}

export async function createFixtureRepo(prefix = "dirgha-release-fixture-"): Promise<FixtureRepo> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  const git = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: path,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "release-test@example.invalid"]);
  git(["config", "user.name", "Release Test"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "tag.gpgsign", "false"]);
  return {
    path,
    git,
    async write(relativePath: string, content: string): Promise<void> {
      const full = join(path, relativePath);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    },
    commit(message: string): void {
      git(["add", "-A"]);
      git(["commit", "-q", "-m", message]);
    },
    tag(name: string, message?: string): void {
      if (message) git(["tag", "-a", name, "-m", message]);
      else git(["tag", name]);
    },
    tags(): string[] {
      return git(["tag", "--list"])
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    },
  };
}

export const GOOD_CI = `name: ci
on: [push, pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`;

export function packageJson(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify(
    {
      name: "@fixture/app",
      version: "1.2.0",
      scripts: {
        test: "vitest run",
        typecheck: "tsc --noEmit",
      },
      dependencies: { "left-pad": "^1.0.0" },
      devDependencies: { vitest: "^1.0.0" },
      ...overrides,
    },
    null,
    2,
  )}\n`;
}

export function lockfile(version: string, dependencies: Record<string, string> = { "left-pad": "^1.0.0" }): string {
  return `${JSON.stringify(
    {
      name: "@fixture/app",
      version,
      lockfileVersion: 3,
      packages: {
        "": {
          name: "@fixture/app",
          version,
          dependencies,
        },
      },
    },
    null,
    2,
  )}\n`;
}

export async function seedStandardRepo(): Promise<FixtureRepo> {
  const repo = await createFixtureRepo();
  await repo.write("package.json", packageJson());
  await repo.write("package-lock.json", lockfile("1.2.0"));
  await repo.write("CHANGELOG.md", "# Changelog\n\n## [1.2.0] - 2026-01-01\n\n- Initial release.\n");
  await repo.write("src/app.ts", "export const version = '1.2.0';\n");
  await repo.write("src/app.test.ts", "import { describe, it, expect } from 'vitest';\n\ndescribe('app', () => { it('works', () => expect(true).toBe(true)); });\n");
  await repo.write(".github/workflows/ci.yml", GOOD_CI);
  repo.commit("chore: initial release");
  repo.tag("v1.2.0", "release v1.2.0");
  await repo.write("src/app.ts", "export const version = '2.0.0-dev';\nexport const planner = true;\n");
  repo.commit("feat(api): add release planner");
  await repo.write("src/app.ts", "export const version = '2.0.0-dev';\nexport const planner = true;\nexport const fixed = true;\n");
  repo.commit("fix: correct changelog ordering");
  await repo.write("src/app.ts", "export const version = '2.0.0';\nexport const planner = true;\nexport const fixed = true;\nexport const breaking = true;\n");
  repo.commit("feat(cli)!: change release output\n\nBREAKING CHANGE: release output is now JSON");
  return repo;
}
