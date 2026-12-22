/**
 * /learn distillation + eval fixture tests.
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { distillSkill } from "../learn.js";
import { loadSkills } from "../loader.js";
import { matchSkills } from "../matcher.js";
import { learnCommand } from "../../cli/slash/learn.js";
import { loadEvalSuite, toEvalTasks } from "../../eval/suite.js";
import { runEvalSuite } from "../../eval/runner.js";
import { verifyArtifact, verifyCommand } from "../../eval/verifier.js";

const tempDirs: string[] = [];

async function tempDir(prefix = "dirgha-learn-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const FIXTURE_MESSAGES = [
  { role: "user", content: "Prepare a release: run tests, update the changelog, then tag." },
  { role: "assistant", content: "Run the focused test suite before tagging." },
];

describe("/learn skill distillation", () => {
  it("writes a valid SKILL.md that loads and matches via the skill loader", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    const result = await distillSkill({
      name: "release-checklist",
      messages: FIXTURE_MESSAGES,
      sourceLabel: "session fixture",
      cwd,
      userHome: home,
    });

    expect(result.name).toBe("release-checklist");
    expect(result.path).toBe(join(cwd, ".dirgha", "skills", "release-checklist", "SKILL.md"));
    expect(result.markdown).toContain("name: release-checklist");
    expect(result.markdown).toContain("description:");
    expect(result.markdown).toContain("triggers:");
    expect(result.markdown).toContain("## Steps");

    const skills = await loadSkills({ cwd, userHome: home, includeBuiltin: false });
    const loaded = skills.find((s) => s.meta.name === "release-checklist");
    expect(loaded).toBeDefined();
    expect(loaded?.source).toBe("project");
    expect(loaded?.meta.description.length).toBeGreaterThan(0);
    expect(loaded?.meta.triggers?.keywords).toContain("release");
    expect(loaded?.body).toContain("Run the focused test suite before tagging.");

    const matched = matchSkills(skills, {
      platform: "cli",
      userMessage: "run the release checklist now",
    });
    expect(matched.map((s) => s.meta.name)).toContain("release-checklist");
  });

  it("passes the shipped skill-learn eval fixture through the eval harness", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    const suitePath = join(repoRoot, "datasets/eval/skill-learn.json");
    const fixturesRoot = join(repoRoot, "datasets/eval/fixtures/skill-learn/good");
    const suite = await loadEvalSuite(suitePath);
    const tasks = toEvalTasks(suite);
    expect(tasks).toHaveLength(8);

    const stageFixture = async (dir: string, target: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const source = join(dir, entry.name);
        const destination = join(target, entry.name);
        if (entry.isDirectory()) {
          await mkdir(destination, { recursive: true });
          await stageFixture(source, destination);
        } else if (entry.isFile()) {
          await mkdir(target, { recursive: true });
          await writeFile(destination, await readFile(source));
        }
      }
    };

    const outcome = await runEvalSuite({
      suiteName: suite.name,
      model: "offline-fixture",
      tasks,
      execute: async (task) => {
        const started = Date.now();
        const root = await tempDir("dirgha-learn-eval-");
        try {
          await stageFixture(join(fixturesRoot, task.id), root);
          const checks = [];
          if (task.expectedArtifact) {
            checks.push(await verifyArtifact(root, task.expectedArtifact));
          }
          if (task.acceptCommand) {
            checks.push(
              await verifyCommand(root, task.acceptCommand, {
                timeoutMs: task.timeoutMs,
                env: { DIRGHA_EVAL_REPO_ROOT: repoRoot },
              }),
            );
          }
          const ok = checks.length > 0 && checks.every((check) => check.ok);
          return {
            result: {
              taskId: task.id,
              ok,
              reason: checks.map((check) => check.reason).join("; ") || "no check",
              durationMs: Date.now() - started,
            },
          };
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    });

    expect(outcome.stoppedReason).toBe("completed");
    expect(outcome.report.results.map((result) => result.taskId)).toEqual(
      expect.arrayContaining(tasks.map((task) => task.id)),
    );
    expect(outcome.report.total).toBe(8);
    expect(outcome.report.passed).toBe(8);
    expect(outcome.report.failed).toBe(0);
  });

  it("/learn slash command distills from a fixture file", async () => {
    const cwd = await tempDir();
    const previousCwd = process.cwd();
    const fixture = join(cwd, "session.json");
    await writeFile(
      fixture,
      JSON.stringify({ messages: FIXTURE_MESSAGES }),
      "utf8",
    );
    try {
      process.chdir(cwd);
      const output = await learnCommand.execute(
        ["release-checklist", "--from", fixture],
        {
          getSession: () => null,
          getSessionStore: () => null,
        } as never,
      );
      expect(output).toContain('Learned skill "release-checklist"');
      const skills = await loadSkills({ cwd, userHome: cwd, includeBuiltin: false });
      expect(skills.some((s) => s.meta.name === "release-checklist")).toBe(true);
    } finally {
      process.chdir(previousCwd);
    }
  });
});
