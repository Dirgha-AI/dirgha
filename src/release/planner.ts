/**
 * Dry-run release planner for the Release & Migration Captain (AV12).
 *
 * Reads a git repository (never mutates it), derives the next semver from
 * conventional commits or an explicit version, renders changelog entries,
 * builds dependency/API migration checklists, flags release risks, and
 * emits a rollout checklist whose consequential steps (tag, push, publish,
 * deploy) are marked gated. The planner never tags, pushes or publishes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { computeActionHash } from "../safety/lokahi-conformance.js";
import {
  RELEASE_PLAN_SCHEMA,
  type ChangelogCategory,
  type ReleaseBump,
  type ReleaseChangelogEntry,
  type ReleaseCommit,
  type ReleaseMigrationItem,
  type ReleasePlan,
  type ReleasePlanOptions,
  type ReleaseRiskFlag,
  type ReleaseRolloutStep,
  type ReleaseVersionSuggestion,
} from "./types.js";

const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const CONVENTIONAL_RE = /^([A-Za-z][A-Za-z0-9-]*)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;
const BREAKING_BODY_RE = /(^|\n)BREAKING[ -]CHANGE:\s*([\s\S]*)/;

export class ReleasePlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleasePlanError";
  }
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseVersion(input: string): ParsedVersion | null {
  const match = SEMVER_RE.exec(input.trim());
  if (!match) return null;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    ...(match[4] ? { prerelease: match[4] } : {}),
  };
}

/** Normalize a semver string to `X.Y.Z[-pre]` (strips a leading `v`). */
export function normalizeVersion(input: string): string {
  const parsed = parseVersion(input);
  if (!parsed) {
    throw new ReleasePlanError(`Invalid semver version: ${JSON.stringify(input)}`);
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ""}`;
}

export function isValidVersion(input: string): boolean {
  return parseVersion(input) !== null;
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

function bumpVersion(current: string, bump: Exclude<ReleaseBump, "none">): string {
  const parsed = parseVersion(current) ?? { major: 0, minor: 0, patch: 0 };
  switch (bump) {
    case "major":
      return `${parsed.major + 1}.0.0`;
    case "minor":
      return `${parsed.major}.${parsed.minor + 1}.0`;
    case "patch":
      return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  }
}

function git(repoPath: string, args: readonly string[]): string {
  try {
    return execFileSync("git", [...args], {
      cwd: repoPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch (error) {
    const err = error as { stderr?: unknown; message?: unknown };
    const detail =
      typeof err.stderr === "string" && err.stderr.trim().length > 0
        ? err.stderr.trim()
        : typeof err.message === "string"
          ? err.message
          : String(error);
    throw new ReleasePlanError(`git ${args.join(" ")} failed: ${detail}`);
  }
}

function tryGit(repoPath: string, args: readonly string[]): string | null {
  try {
    return git(repoPath, args);
  } catch {
    return null;
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") out[key] = raw;
  }
  return out;
}

function categoryForType(type: string): ChangelogCategory {
  switch (type.toLowerCase()) {
    case "feat":
      return "Added";
    case "fix":
      return "Fixed";
    case "perf":
    case "refactor":
    case "style":
    case "revert":
      return "Changed";
    case "docs":
      return "Docs";
    case "test":
    case "tests":
      return "Tests";
    case "build":
    case "ci":
    case "chore":
      return "Chore";
    default:
      return "Other";
  }
}

function parseCommit(raw: string): ReleaseCommit | null {
  const record = raw.replace(/^\n+/, "");
  if (!record.trim()) return null;
  const [hash = "", subject = "", body = ""] = record.split("\x1f");
  if (!hash) return null;
  const conventional = CONVENTIONAL_RE.exec(subject.trim());
  const type = conventional?.[1]?.toLowerCase() ?? "other";
  const scope = conventional?.[2]?.trim() || undefined;
  const bang = conventional?.[3] === "!";
  const description = conventional?.[4]?.trim() ?? subject.trim();
  const breaking = bang || BREAKING_BODY_RE.test(body);
  return {
    hash,
    shortHash: hash.slice(0, 7),
    type,
    ...(scope ? { scope } : {}),
    subject: subject.trim(),
    description,
    category: categoryForType(type),
    breaking,
  };
}

function collectCommits(repoPath: string, baseRef: string | null): ReleaseCommit[] {
  const range = baseRef ? `${baseRef}..HEAD` : "HEAD";
  const raw = tryGit(repoPath, ["log", range, "--format=%H%x1f%s%x1f%b%x1e"]);
  if (!raw) return [];
  return raw
    .split("\x1e")
    .map(parseCommit)
    .filter((entry): entry is ReleaseCommit => entry !== null);
}

function changelogEntries(commits: readonly ReleaseCommit[]): ReleaseChangelogEntry[] {
  return commits.map((commit) => ({
    category: commit.breaking ? "Breaking Changes" : commit.category,
    ...(commit.scope ? { scope: commit.scope } : {}),
    description: commit.description,
    hash: commit.hash,
    shortHash: commit.shortHash,
    breaking: commit.breaking,
  }));
}

const CATEGORY_ORDER: readonly ChangelogCategory[] = [
  "Breaking Changes",
  "Added",
  "Fixed",
  "Changed",
  "Tests",
  "Docs",
  "Chore",
  "Other",
];

function renderChangelog(
  version: string,
  date: string,
  entries: readonly ReleaseChangelogEntry[],
  baseRef: string | null,
): string {
  const lines: string[] = [`## [${version}] - ${date}`, ""];
  if (entries.length === 0) {
    lines.push(`No commits since ${baseRef ?? "the start of history"}.`, "");
    return lines.join("\n");
  }
  for (const category of CATEGORY_ORDER) {
    const inCategory = entries.filter((entry) => entry.category === category);
    if (inCategory.length === 0) continue;
    lines.push(`### ${category}`, "");
    for (const entry of inCategory) {
      const prefix = entry.scope ? `**${entry.scope}:** ` : "";
      lines.push(`- ${prefix}${entry.description} (${entry.shortHash})`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function latestSemverTag(repoPath: string): { tag: string; version: string } | null {
  const raw = tryGit(repoPath, ["tag", "--list"]) ?? "";
  const candidates = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((tag) => tag.length > 0 && isValidVersion(tag))
    .map((tag) => ({ tag, version: normalizeVersion(tag) }));
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => compareVersions(right.version, left.version));
  return candidates[0] ?? null;
}

function suggestVersion(
  current: string,
  commits: readonly ReleaseCommit[],
  explicitVersion: string | undefined,
): ReleaseVersionSuggestion {
  const breaking = commits.filter((commit) => commit.breaking).length;
  const features = commits.filter((commit) => commit.type === "feat" && !commit.breaking).length;
  if (explicitVersion !== undefined) {
    const next = normalizeVersion(explicitVersion);
    const comparison = compareVersions(next, current);
    const currentParsed = parseVersion(current);
    const nextParsed = parseVersion(next);
    let bump: ReleaseBump = "none";
    if (comparison > 0 && currentParsed && nextParsed) {
      if (nextParsed.major > currentParsed.major) bump = "major";
      else if (nextParsed.minor > currentParsed.minor) bump = "minor";
      else bump = "patch";
    }
    return {
      current,
      next,
      bump,
      source: "explicit",
      reasons: [`explicit version override: ${next}`],
    };
  }
  if (breaking > 0) {
    return {
      current,
      next: bumpVersion(current, "major"),
      bump: "major",
      source: "commits",
      reasons: [`${breaking} breaking commit${breaking === 1 ? "" : "s"} detected`],
    };
  }
  if (features > 0) {
    return {
      current,
      next: bumpVersion(current, "minor"),
      bump: "minor",
      source: "commits",
      reasons: [`${features} feature commit${features === 1 ? "" : "s"} detected`],
    };
  }
  if (commits.length > 0) {
    return {
      current,
      next: bumpVersion(current, "patch"),
      bump: "patch",
      source: "commits",
      reasons: [`${commits.length} non-breaking commit${commits.length === 1 ? "" : "s"} detected`],
    };
  }
  return {
    current,
    next: current,
    bump: "none",
    source: "commits",
    reasons: ["no commits since base ref"],
  };
}

const TEST_FILE_RE =
  /(^|\/)(__tests__\/|tests?\/|.*\.(test|spec)\.[cm]?[jt]sx?$|test_[^/]+\.py$|[^/]+_test\.py$)/;
const CI_FILE_RE =
  /^(\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/config\.ya?ml|azure-pipelines\.ya?ml|Jenkinsfile)$/;
const API_SURFACE_RE =
  /(^src\/index\.[cm]?[jt]s$|^src\/sdk\/|^packages\/sdk\/|\.d\.ts$|^docs\/api\/|^protocol\/|openapi\.(ya?ml|json)$)/i;

function risk(
  id: string,
  severity: ReleaseRiskFlag["severity"],
  title: string,
  detail: string,
): ReleaseRiskFlag {
  return { id, severity, title, detail };
}

function dependencyMap(pkg: Record<string, unknown> | null, kind: "dependencies" | "devDependencies"): Record<string, string> {
  if (!pkg) return {};
  return stringRecord(pkg[kind]);
}

function dependencyMigration(
  basePkg: Record<string, unknown> | null,
  currentPkg: Record<string, unknown> | null,
  baseRef: string | null,
): ReleaseMigrationItem[] {
  if (!currentPkg) {
    return [
      {
        id: "dependencies-no-manifest",
        area: "dependency",
        description: "No package.json found; dependency migration cannot be evaluated.",
        status: "ok",
      },
    ];
  }
  if (!basePkg) {
    const runtime = Object.keys(dependencyMap(currentPkg, "dependencies")).length;
    const dev = Object.keys(dependencyMap(currentPkg, "devDependencies")).length;
    return [
      {
        id: "dependencies-baseline",
        area: "dependency",
        description: `No base tag to diff; review current dependency manifest (${runtime} runtime, ${dev} dev).`,
        status: "review",
        details: { runtime, dev, baseRef },
      },
    ];
  }
  const items: ReleaseMigrationItem[] = [];
  for (const kind of ["dependencies", "devDependencies"] as const) {
    const before = dependencyMap(basePkg, kind);
    const after = dependencyMap(currentPkg, kind);
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const name of names) {
      const from = before[name];
      const to = after[name];
      if (from === to) continue;
      if (from === undefined && to !== undefined) {
        items.push({
          id: `dep-added-${kind}-${name}`.replace(/[^A-Za-z0-9_.-]/g, "-"),
          area: "dependency",
          description: `${kind}: dependency ${name} added at ${to}`,
          status: "review",
          details: { name, kind, change: "added", to },
        });
      } else if (from !== undefined && to === undefined) {
        items.push({
          id: `dep-removed-${kind}-${name}`.replace(/[^A-Za-z0-9_.-]/g, "-"),
          area: "dependency",
          description: `${kind}: dependency ${name} removed (was ${from})`,
          status: "review",
          details: { name, kind, change: "removed", from },
        });
      } else if (from !== undefined && to !== undefined) {
        items.push({
          id: `dep-changed-${kind}-${name}`.replace(/[^A-Za-z0-9_.-]/g, "-"),
          area: "dependency",
          description: `${kind}: dependency ${name} changed from ${from} to ${to}`,
          status: "review",
          details: { name, kind, change: "changed", from, to },
        });
      }
    }
  }
  if (items.length === 0) {
    items.push({
      id: "dependencies-unchanged",
      area: "dependency",
      description: `No dependency manifest changes since ${baseRef ?? "base"}.`,
      status: "ok",
    });
  }
  return items;
}

function apiMigration(commits: readonly ReleaseCommit[], changedFiles: readonly string[]): ReleaseMigrationItem[] {
  const items: ReleaseMigrationItem[] = [];
  const breaking = commits.filter((commit) => commit.breaking);
  if (breaking.length > 0) {
    items.push({
      id: "api-breaking-changes",
      area: "api",
      description: `Document migration path for ${breaking.length} breaking change${breaking.length === 1 ? "" : "s"} and update API docs.`,
      status: "action_required",
      details: { commits: breaking.map((commit) => commit.shortHash) },
    });
  }
  const surfaces = changedFiles.filter((file) => API_SURFACE_RE.test(file));
  for (const [index, file] of surfaces.entries()) {
    items.push({
      id: `api-surface-${index + 1}`,
      area: "api",
      description: `Review public API surface change in ${file} for compatibility and migration notes.`,
      status: "review",
      details: { file },
    });
  }
  if (items.length === 0) {
    items.push({
      id: "api-unchanged",
      area: "api",
      description: "No public API surface changes detected since base.",
      status: "ok",
    });
  }
  return items;
}

function buildSteps(
  nextVersion: string,
  pkg: Record<string, unknown> | null,
  tsconfigExists: boolean,
): ReleaseRolloutStep[] {
  const scripts = pkg ? stringRecord(pkg.scripts) : {};
  const testCommand = scripts.test ? "npm test" : "npm test # no test script configured";
  const typecheckCommand = scripts.typecheck
    ? "npm run typecheck"
    : tsconfigExists
      ? "npx tsc --noEmit -p tsconfig.json"
      : "# no typecheck configured";
  const packageName =
    pkg && typeof pkg.name === "string" && pkg.name.trim().length > 0 ? pkg.name.trim() : "package";
  const tagName = `v${nextVersion}`;
  const steps: ReleaseRolloutStep[] = [
    {
      id: "run-tests",
      title: "Run the test suite",
      description: "Execute the repository test suite and record the exact command and result.",
      command: testCommand,
      gated: false,
      version: nextVersion,
    },
    {
      id: "typecheck",
      title: "Run typecheck",
      description: "Verify the project typechecks before cutting the release.",
      command: typecheckCommand,
      gated: false,
      version: nextVersion,
    },
    {
      id: "update-changelog",
      title: `Update CHANGELOG.md for ${tagName}`,
      description: "Insert the rendered changelog entries under the next version heading.",
      command: `# apply rendered changelog entries for ${tagName} to CHANGELOG.md`,
      gated: false,
      version: nextVersion,
    },
    {
      id: "tag",
      title: `Create annotated tag ${tagName}`,
      description: "Create the release tag. Requires an approval bound to this tag and version.",
      command: `git tag -a ${tagName} -m "release ${tagName}"`,
      gated: true,
      action: "tag",
      target: tagName,
      version: nextVersion,
    },
    {
      id: "push",
      title: `Push ${tagName} to origin`,
      description: "Push the release tag. Requires an approval bound to this refspec and version.",
      command: `git push origin ${tagName}`,
      gated: true,
      action: "push",
      target: `origin ${tagName}`,
      version: nextVersion,
    },
    {
      id: "publish",
      title: `Publish ${packageName}@${nextVersion}`,
      description: "Publish the package. Requires an approval bound to this package and version.",
      command: "npm publish",
      gated: true,
      action: "publish",
      target: `${packageName}@${nextVersion}`,
      version: nextVersion,
    },
    {
      id: "deploy",
      title: `Deploy ${tagName}`,
      description: "Run the deployment pipeline. Requires an approval bound to this deployment target.",
      command: scripts.deploy ? "npm run deploy" : `# run the deployment pipeline for ${tagName}`,
      gated: true,
      action: "deploy",
      target: "production",
      version: nextVersion,
    },
  ];
  return steps;
}

function scanCiRisks(repoPath: string, files: readonly string[]): ReleaseRiskFlag[] {
  const risks: ReleaseRiskFlag[] = [];
  const ciFiles = files.filter((file) => CI_FILE_RE.test(file));
  if (ciFiles.length === 0) {
    risks.push(
      risk(
        "missing_ci_config",
        "medium",
        "No CI configuration found",
        "No workflow or pipeline configuration was detected; CI gating is unverified.",
      ),
    );
    return risks;
  }
  let sawTestStep = false;
  for (const file of ciFiles) {
    const content = readText(join(repoPath, file)) ?? "";
    if (/\btest\b|vitest|jest|pytest|npm\s+(run\s+)?test/i.test(content)) sawTestStep = true;
    if (/pull_request_target/.test(content)) {
      risks.push(
        risk(
          "ci_pull_request_target",
          "high",
          "CI uses pull_request_target",
          `${file} uses pull_request_target, which can expose secrets to fork PRs.`,
        ),
      );
    }
    if (/uses:\s*[^\s@]+@(main|master)\b/.test(content)) {
      risks.push(
        risk(
          "unpinned_ci_action",
          "medium",
          "CI action pinned to a moving branch",
          `${file} references an action on main/master instead of a pinned ref.`,
        ),
      );
    }
    if (/permissions:\s*write-all\b/.test(content)) {
      risks.push(
        risk(
          "ci_write_all_permissions",
          "high",
          "CI grants write-all permissions",
          `${file} requests write-all workflow permissions.`,
        ),
      );
    }
  }
  if (!sawTestStep) {
    risks.push(
      risk(
        "ci_missing_test_step",
        "medium",
        "CI config has no visible test step",
        "No test command was found in the detected CI configuration.",
      ),
    );
  }
  return risks;
}

/**
 * Compute a complete dry-run release plan for `options.repoPath`.
 * Read-only: only git introspection and file reads are performed.
 */
export function planRelease(options: ReleasePlanOptions): ReleasePlan {
  const repoPath = resolve(options.repoPath);
  if (!existsSync(repoPath)) {
    throw new ReleasePlanError(`Repository path does not exist: ${repoPath}`);
  }
  const inside = tryGit(repoPath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") {
    throw new ReleasePlanError(`Not a git repository: ${repoPath}`);
  }

  const now = options.now ?? new Date();
  const headRef = tryGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || "HEAD";
  const pkgText = readText(join(repoPath, "package.json"));
  const pkg = parseJsonObject(pkgText);
  const pkgVersionRaw = pkg && typeof pkg.version === "string" ? pkg.version.trim() : undefined;
  const pkgVersion = pkgVersionRaw && isValidVersion(pkgVersionRaw) ? normalizeVersion(pkgVersionRaw) : undefined;

  const latestTag = latestSemverTag(repoPath);
  const baseRef = latestTag?.tag ?? null;
  const baseVersion = latestTag?.version ?? pkgVersion ?? "0.0.0";
  const currentVersion = baseVersion;

  const commits = collectCommits(repoPath, baseRef);
  const version = suggestVersion(currentVersion, commits, options.explicitVersion);
  const entries = changelogEntries(commits);
  const date = now.toISOString().slice(0, 10);
  const rendered = renderChangelog(version.next, date, entries, baseRef);

  const trackedFiles = (tryGit(repoPath, ["ls-files"]) ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const changedFiles = baseRef
    ? (tryGit(repoPath, ["diff", "--name-only", `${baseRef}..HEAD`]) ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : trackedFiles;

  const changelogText = readText(join(repoPath, "CHANGELOG.md"));
  const changelogExists = changelogText !== null && changelogText.trim().length > 0;

  const risks: ReleaseRiskFlag[] = [];

  if (version.bump === "major" || commits.some((commit) => commit.breaking)) {
    const breakingCount = commits.filter((commit) => commit.breaking).length;
    risks.push(
      risk(
        "breaking_change",
        "high",
        "Breaking changes detected",
        `${breakingCount} breaking commit${breakingCount === 1 ? "" : "s"} will require a major version bump and migration notes.`,
      ),
    );
  }

  if (!changelogExists) {
    risks.push(
      risk(
        "missing_changelog",
        "high",
        "Missing CHANGELOG.md",
        "CHANGELOG.md is absent or empty; release notes have nowhere to land.",
      ),
    );
  } else if (changelogText?.includes(`[${version.next}]`)) {
    risks.push(
      risk(
        "changelog_version_exists",
        "low",
        "CHANGELOG already mentions the next version",
        `CHANGELOG.md already contains a heading for ${version.next}.`,
      ),
    );
  }

  const testFiles = trackedFiles.filter((file) => TEST_FILE_RE.test(file));
  const scripts = pkg ? stringRecord(pkg.scripts) : {};
  const hasTestScript = typeof scripts.test === "string" && scripts.test.trim().length > 0;
  if (testFiles.length === 0) {
    risks.push(
      risk(
        "missing_tests",
        "high",
        "Missing tests",
        hasTestScript
          ? "No test files were found in the repository."
          : "No test files and no package.json test script were found in the repository.",
      ),
    );
  } else if (!hasTestScript) {
    risks.push(
      risk(
        "missing_test_script",
        "medium",
        "No package.json test script",
        "Test files exist but package.json has no test script to run them.",
      ),
    );
  }

  if (baseRef && pkgVersion && pkgVersion !== baseVersion) {
    risks.push(
      risk(
        "package_version_mismatch",
        "medium",
        "package.json version differs from latest tag",
        `package.json is ${pkgVersion} but the latest tag ${baseRef} is ${baseVersion}.`,
      ),
    );
  }

  if (pkgText !== null && pkg === null) {
    risks.push(
      risk(
        "invalid_package_json",
        "high",
        "Invalid package.json",
        "package.json could not be parsed as a JSON object.",
      ),
    );
  }

  const lockPath = join(repoPath, "package-lock.json");
  const lockText = readText(lockPath);
  const lockExists = lockText !== null;
  const lock = parseJsonObject(lockText);
  if (lockText !== null && lock === null) {
    risks.push(
      risk(
        "invalid_lockfile",
        "high",
        "Invalid package-lock.json",
        "package-lock.json could not be parsed as a JSON object.",
      ),
    );
  }
  if (lock) {
    const driftReasons: string[] = [];
    const lockRootVersion = typeof lock.version === "string" ? lock.version : undefined;
    const packages = isRecord(lock.packages) ? lock.packages : undefined;
    const rootEntry = packages && isRecord(packages[""]) ? packages[""] : undefined;
    const packageEntryVersion =
      rootEntry && typeof rootEntry.version === "string" ? rootEntry.version : undefined;
    if (pkgVersion && lockRootVersion && lockRootVersion !== pkgVersion) {
      driftReasons.push(`lockfile version ${lockRootVersion} differs from package.json ${pkgVersion}`);
    }
    if (pkgVersion && packageEntryVersion && packageEntryVersion !== pkgVersion) {
      driftReasons.push(
        `lockfile packages[""].version ${packageEntryVersion} differs from package.json ${pkgVersion}`,
      );
    }
    if (changedFiles.includes("package.json") && lockExists && !changedFiles.includes("package-lock.json")) {
      driftReasons.push("package.json changed since the base ref without a matching package-lock.json change");
    }
    if (driftReasons.length > 0) {
      risks.push(
        risk(
          "lockfile_drift",
          "high",
          "Lockfile drift",
          driftReasons.join("; "),
        ),
      );
    }
  } else if (pkg && !lockExists) {
    const dependencyCount =
      Object.keys(dependencyMap(pkg, "dependencies")).length +
      Object.keys(dependencyMap(pkg, "devDependencies")).length;
    if (dependencyCount > 0) {
      risks.push(
        risk(
          "missing_lockfile",
          "low",
          "No package-lock.json",
          "Dependencies are declared without a lockfile to pin resolved versions.",
        ),
      );
    }
  }

  const dirty = (tryGit(repoPath, ["status", "--porcelain"]) ?? "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .filter((line) => {
      const path = line.slice(3).trim();
      return !path.startsWith(".dirgha/");
    });
  if (dirty.length > 0) {
    risks.push(
      risk(
        "dirty_worktree",
        "medium",
        "Working tree is dirty",
        `${dirty.length} uncommitted path${dirty.length === 1 ? "" : "s"} present before release.`,
      ),
    );
  }

  risks.push(...scanCiRisks(repoPath, trackedFiles));

  let basePkg: Record<string, unknown> | null = null;
  if (baseRef) {
    const baseText = tryGit(repoPath, ["show", `${baseRef}:package.json`]);
    basePkg = parseJsonObject(baseText);
  }
  const dependencies = dependencyMigration(basePkg, pkg, baseRef);
  const api = apiMigration(commits, changedFiles);
  const steps = buildSteps(version.next, pkg, existsSync(join(repoPath, "tsconfig.json")));

  const planDigest = computeActionHash("release.plan", {
    repoPath,
    baseRef,
    headRef,
    version: version.next,
    commits: commits.map((commit) => commit.hash),
    risks: risks.map((entry) => entry.id),
    steps: steps.map((step) => step.id),
  });

  return {
    schema: RELEASE_PLAN_SCHEMA,
    repoPath,
    generatedAt: now.toISOString(),
    dryRun: true,
    baseRef,
    baseVersion,
    headRef,
    version,
    commits,
    changelog: {
      path: join(repoPath, "CHANGELOG.md"),
      exists: changelogExists,
      rendered,
      entries,
    },
    migration: { dependencies, api },
    risks,
    steps,
    planDigest,
  };
}
