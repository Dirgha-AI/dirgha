/**
 * AV12 dry-run release planner tests over temporary git fixtures.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReleasePlanError,
  compareVersions,
  normalizeVersion,
  planRelease,
  type ReleasePlan,
} from "../index.js";
import {
  GOOD_CI,
  createFixtureRepo,
  lockfile,
  packageJson,
  seedStandardRepo,
  type FixtureRepo,
} from "./fixture.js";

const cleanup: FixtureRepo[] = [];

async function repo(): Promise<FixtureRepo> {
  const created = await createFixtureRepo();
  cleanup.push(created);
  return created;
}

afterEach(async () => {
  while (cleanup.length > 0) {
    const entry = cleanup.pop();
    if (entry) await rm(entry.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function riskIds(plan: ReleasePlan): string[] {
  return plan.risks.map((entry) => entry.id);
}

describe("release planner (AV12)", () => {
  it("computes semver, changelog entries, migration checklist, risks and gated steps", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const plan = planRelease({ repoPath: fixture.path, now: new Date("2026-12-19T12:00:00Z") });

    expect(plan.schema).toBe("dirgha.release-plan/1");
    expect(plan.dryRun).toBe(true);
    expect(plan.baseRef).toBe("v1.2.0");
    expect(plan.baseVersion).toBe("1.2.0");
    expect(plan.version).toMatchObject({
      current: "1.2.0",
      next: "2.0.0",
      bump: "major",
      source: "commits",
    });
    expect(plan.commits).toHaveLength(3);
    expect(plan.changelog.exists).toBe(true);
    expect(plan.changelog.entries.map((entry) => entry.category)).toEqual([
      "Breaking Changes",
      "Fixed",
      "Added",
    ]);
    expect(plan.changelog.rendered).toContain("## [2.0.0] - 2026-12-19");
    expect(plan.changelog.rendered).toContain("### Breaking Changes");
    expect(plan.changelog.rendered).toContain("change release output");
    expect(plan.changelog.rendered).toContain("add release planner");

    expect(plan.migration.api.map((item) => item.id)).toContain("api-breaking-changes");
    expect(plan.migration.api.find((item) => item.id === "api-breaking-changes")?.status).toBe(
      "action_required",
    );
    expect(plan.migration.dependencies.map((item) => item.id)).toContain("dependencies-unchanged");

    const risks = riskIds(plan);
    expect(risks).toContain("breaking_change");
    expect(risks).not.toContain("missing_changelog");
    expect(risks).not.toContain("missing_tests");
    expect(risks).not.toContain("lockfile_drift");
    expect(risks).not.toContain("missing_ci_config");

    const byId = new Map(plan.steps.map((step) => [step.id, step]));
    expect(byId.get("run-tests")).toMatchObject({ gated: false, command: "npm test" });
    expect(byId.get("typecheck")).toMatchObject({ gated: false, command: "npm run typecheck" });
    expect(byId.get("update-changelog")?.gated).toBe(false);
    expect(byId.get("tag")).toMatchObject({
      gated: true,
      action: "tag",
      target: "v2.0.0",
      command: 'git tag -a v2.0.0 -m "release v2.0.0"',
    });
    expect(byId.get("push")).toMatchObject({
      gated: true,
      action: "push",
      target: "origin v2.0.0",
    });
    expect(byId.get("publish")).toMatchObject({
      gated: true,
      action: "publish",
      target: "@fixture/app@2.0.0",
    });
    expect(byId.get("deploy")).toMatchObject({
      gated: true,
      action: "deploy",
      target: "production",
    });

    // Dry-run planning never creates tags or mutates the repo.
    expect(fixture.tags()).toEqual(["v1.2.0"]);
  });

  it("honours an explicit version override", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const plan = planRelease({ repoPath: fixture.path, explicitVersion: "v3.1.0" });
    expect(plan.version).toMatchObject({
      current: "1.2.0",
      next: "3.1.0",
      bump: "major",
      source: "explicit",
    });
    expect(plan.changelog.rendered).toContain("## [3.1.0]");
    expect(plan.steps.find((step) => step.id === "tag")?.target).toBe("v3.1.0");
  });

  it("suggests a minor bump for feature commits and a patch bump for fixes", async () => {
    const fixture = await repo();
    await fixture.write("package.json", packageJson({ version: "1.0.0" }));
    await fixture.write("package-lock.json", lockfile("1.0.0"));
    await fixture.write("CHANGELOG.md", "# Changelog\n");
    await fixture.write("src/app.test.ts", "test('ok', () => {});\n");
    await fixture.write(".github/workflows/ci.yml", GOOD_CI);
    fixture.commit("chore: init");
    fixture.tag("v1.0.0");
    await fixture.write("src/app.ts", "export const a = 1;\n");
    fixture.commit("feat: add feature");
    expect(planRelease({ repoPath: fixture.path }).version.next).toBe("1.1.0");

    const patchFixture = await repo();
    await patchFixture.write("package.json", packageJson({ version: "1.0.0" }));
    await patchFixture.write("package-lock.json", lockfile("1.0.0"));
    await patchFixture.write("CHANGELOG.md", "# Changelog\n");
    await patchFixture.write("src/app.test.ts", "test('ok', () => {});\n");
    await patchFixture.write(".github/workflows/ci.yml", GOOD_CI);
    patchFixture.commit("chore: init");
    patchFixture.tag("v1.0.0");
    await patchFixture.write("src/app.ts", "export const a = 1;\n");
    patchFixture.commit("fix: repair thing");
    expect(planRelease({ repoPath: patchFixture.path }).version.next).toBe("1.0.1");
  });

  it("flags missing CHANGELOG.md, missing tests and missing CI config", async () => {
    const fixture = await repo();
    await fixture.write("package.json", JSON.stringify({ name: "bare-fixture", version: "1.0.0" }));
    await fixture.write("src/index.js", "export const x = 1;\n");
    fixture.commit("feat: initial");
    const plan = planRelease({ repoPath: fixture.path });
    const risks = riskIds(plan);
    expect(risks).toContain("missing_changelog");
    expect(risks).toContain("missing_tests");
    expect(risks).toContain("missing_ci_config");
    expect(plan.changelog.exists).toBe(false);
    expect(plan.version.next).toBe("1.1.0");
    expect(plan.steps.find((step) => step.id === "run-tests")?.gated).toBe(false);
  });

  it("flags lockfile drift, dependency changes and CI workflow risks", async () => {
    const fixture = await repo();
    await fixture.write(
      "package.json",
      packageJson({ version: "1.0.0", dependencies: { "left-pad": "^1.0.0", zod: "^1.0.0" } }),
    );
    await fixture.write(
      "package-lock.json",
      lockfile("1.0.0", { "left-pad": "^1.0.0", zod: "^1.0.0" }),
    );
    await fixture.write("CHANGELOG.md", "# Changelog\n");
    await fixture.write("src/app.test.ts", "test('ok', () => {});\n");
    await fixture.write(".github/workflows/ci.yml", GOOD_CI);
    fixture.commit("chore: initial");
    fixture.tag("v1.0.0");

    await fixture.write(
      "package.json",
      packageJson({
        version: "1.1.0",
        dependencies: { "left-pad": "^1.0.0", zod: "^2.0.0" },
      }),
    );
    await fixture.write(
      ".github/workflows/ci.yml",
      `name: ci
on: pull_request_target
permissions: write-all
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@main
      - run: npm test
`,
    );
    fixture.commit("ci: update workflow and dependencies");

    const plan = planRelease({ repoPath: fixture.path });
    const risks = riskIds(plan);
    expect(risks).toContain("lockfile_drift");
    expect(risks).toContain("ci_pull_request_target");
    expect(risks).toContain("unpinned_ci_action");
    expect(risks).toContain("ci_write_all_permissions");
    expect(plan.migration.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "dep-changed-dependencies-zod",
          area: "dependency",
          status: "review",
        }),
      ]),
    );
  });

  it("rejects non-repository paths and compares versions deterministically", async () => {
    const plainDir = await mkdtemp(join(tmpdir(), "dirgha-release-nonrepo-"));
    cleanup.push({ path: plainDir } as FixtureRepo);
    expect(() => planRelease({ repoPath: plainDir })).toThrow(ReleasePlanError);
    expect(normalizeVersion("v1.2.3")).toBe("1.2.3");
    expect(compareVersions("2.0.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.2.0", "1.2.0")).toBe(0);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(-1);
  });
});
