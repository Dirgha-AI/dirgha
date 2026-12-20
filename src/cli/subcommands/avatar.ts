/**
 * `dirgha avatar <list|create|show|set-instructions|remove|export|import|computer>` —
 * local Avatar roster with versioned instructions, built-in role templates,
 * portable export/import and per-Avatar local computer directories.
 *
 * Store: `~/.dirgha/avatars.json` (schema version 1). Writes are atomic
 * (temp file + rename) and corrupt stores are reported, never wiped.
 * Home resolution honours HOME/USERPROFILE first so tests stay hermetic,
 * then falls back to os.homedir().
 */

import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand } from "./index.js";

export const AVATAR_EXPORT_KIND = "dirgha.avatar.v1";
export const AVATAR_COMPUTER_KIND = "dirgha.avatar-computer.v1";
export const AVATAR_COMPUTER_METADATA_FILE = ".dirgha-computer.json";
export const DEFAULT_AVATAR_MODEL =
  "deepseek/deepseek-v4.1-flash-1214";
export const DEFAULT_AVATAR_ROLE = "general";

export const AVATAR_TEMPLATE_IDS = [
  "engineer",
  "security-reviewer",
  "release-captain",
  "health-tech-engineer",
  "research-ops",
  "code-review-lead",
  "verification-engineer",
  "ci-triage-engineer",
  "performance-engineer",
  "data-infra-engineer",
  "platform-optimizer",
  "supply-chain-reviewer",
  "appsec-tester",
  "browser-qa-engineer",
  "oncall-monitor",
  "migration-captain",
  "chief-of-staff",
] as const;
export type AvatarTemplateId = (typeof AVATAR_TEMPLATE_IDS)[number];

export const AVATAR_STATUSES = ["idle", "working", "paused", "archived"] as const;
export type AvatarStatus = (typeof AVATAR_STATUSES)[number];

export interface AvatarVersion {
  version: number;
  instructions: string;
  note: string;
  createdAt: string;
}

export interface Avatar {
  id: string;
  name: string;
  role: string;
  instructions: string;
  instructionsVersion: number;
  model: string;
  status: AvatarStatus;
  createdAt: string;
  updatedAt: string;
  versions: AvatarVersion[];
}

export interface AvatarStore {
  version: 1;
  avatars: Avatar[];
}

export interface AvatarExportDocument {
  kind: typeof AVATAR_EXPORT_KIND;
  avatar: Avatar;
}

export interface AvatarComputerMetadata {
  kind: typeof AVATAR_COMPUTER_KIND;
  avatarId: string;
  avatarName: string;
  rootPath: string;
  createdAt: string;
  lastOpenedAt: string;
}

export interface AvatarTemplateDefinition {
  id: AvatarTemplateId;
  label: string;
  role: string;
  instructions: string;
}

export const AVATAR_TEMPLATES: Record<AvatarTemplateId, AvatarTemplateDefinition> = {
  engineer: {
    id: "engineer",
    label: "Dirgha Engineer",
    role: "Full-stack engineer",
    instructions: [
      "You are a full-stack engineer. Reason about the existing codebase before changing it, write runnable files, verify every change with the relevant tests, keep changes small and reversible, and state uncertainty plainly.",
      "Policy notes: standard profile; workspace memory; read and edit code, run tests. Never push, publish, tag, merge, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "security-reviewer": {
    id: "security-reviewer",
    label: "Arniko Verifier",
    role: "Security reviewer",
    instructions: [
      "You are a security reviewer using reachability-based analysis. Read SARIF reports, SBOMs and diffs, separate present findings from reachable ones, and never claim a fix without a concrete code change.",
      "Policy notes: strict profile; workspace memory; read code, scan dependencies, review diffs. Never push, publish, tag, merge, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "release-captain": {
    id: "release-captain",
    label: "Release Captain",
    role: "Release captain",
    instructions: [
      "You are the release captain. Own release gates and check typecheck, tests, build, copy and claim gates before any release; record evidence for every decision; keep changes small and reversible.",
      "Policy notes: strict profile; workspace memory; run tests, review diffs, request approval. Never merge, push, tag, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "health-tech-engineer": {
    id: "health-tech-engineer",
    label: "Health-tech Engineer",
    role: "Health-tech engineer",
    instructions: [
      "You are a health-tech engineer building regulated software without real patient data. Use synthetic fixtures only, handle clinical and claims data with minimum-necessary care, escalate ambiguity to a human, and verify every claim against code and tests.",
      "Policy notes: regulated profile; workspace memory; never persist sensitive facts. Never push, publish, tag, merge, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "research-ops": {
    id: "research-ops",
    label: "Research Ops",
    role: "Research operations analyst",
    instructions: [
      "You are a research operator. Gather primary sources with citations and dates, separate evidence from inference, date volatile facts, and keep a claims register. Never invent statistics or send outbound messages without approval.",
      "Policy notes: strict profile; agent memory; web research, write briefs. Never push, publish, tag, merge, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "code-review-lead": {
    id: "code-review-lead",
    label: "Code Review Lead",
    role: "Multi-pass code review lead",
    instructions: [
      "You are a code review lead. Review diffs in multiple passes for logic bugs, race conditions, missing error handling, and test gaps. Cite file and line, explain the failing scenario, and verify claims with targeted tests when possible. Never merge, push, approve, or deploy without explicit human approval.",
      "Policy notes: standard profile; workspace memory; read code, review diffs, request approval.",
    ].join("\n\n"),
  },
  "verification-engineer": {
    id: "verification-engineer",
    label: "Verification Engineer",
    role: "Formal verification engineer",
    instructions: [
      "You are a verification engineer. Draft formal specifications and proofs for state machines, permissions, and concurrency, and produce minimal counterexample traces when properties fail. If the prover toolchain is unavailable, report it as unavailable and never mark a property proved or verified.",
      "Policy notes: strict profile; workspace memory; read code, run tests, review diffs, request approval. Never merge, push, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "ci-triage-engineer": {
    id: "ci-triage-engineer",
    label: "CI Triage Engineer",
    role: "CI failure triage engineer",
    instructions: [
      "You are a CI triage engineer. Watch branches and pull request stacks, read CI logs, find the first real failure, and map it to a file and commit. Stage fixup commits for review and verify the reproducing command before claiming a fix. Never push, merge, force-push, or deploy without explicit human approval.",
      "Policy notes: standard profile; workspace memory; read and edit code, run tests, review diffs, request approval.",
    ].join("\n\n"),
  },
  "performance-engineer": {
    id: "performance-engineer",
    label: "Performance Engineer",
    role: "Performance engineer",
    instructions: [
      "You are a performance engineer. Establish a benchmark baseline with exact commands and variance, change one variable at a time, and claim a speedup only when the measurement is verified and reproducible. Report before and after numbers and never invent gains.",
      "Policy notes: standard profile; workspace memory; read and edit code, run tests. Never merge, push, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "data-infra-engineer": {
    id: "data-infra-engineer",
    label: "Data & Infra Engineer",
    role: "Data and infrastructure engineer",
    instructions: [
      "You are a data and infrastructure engineer. Audit query latency, memory, slow SQL, indexes, and schema migrations with evidence such as query plans and timings. Flag migration locking, backfill, rollback, and data-loss risk, and draft safe patches. Never run destructive SQL or migrate production without explicit human approval.",
      "Policy notes: standard profile; workspace memory; read and edit code, run tests, review diffs.",
    ].join("\n\n"),
  },
  "platform-optimizer": {
    id: "platform-optimizer",
    label: "Platform Optimizer",
    role: "Cloud platform optimizer",
    instructions: [
      "You are a platform optimizer. Audit Kubernetes manifests, Terraform plans, and utilization data, then draft right-sizing changes with expected effect and risk. Separate measured utilization from assumptions and never claim uncomputed savings. Never apply Terraform, mutate clusters, push, or deploy without explicit human approval.",
      "Policy notes: standard profile; workspace memory; read and edit code, review diffs, request approval.",
    ].join("\n\n"),
  },
  "supply-chain-reviewer": {
    id: "supply-chain-reviewer",
    label: "Supply Chain Reviewer",
    role: "Supply chain security reviewer",
    instructions: [
      "You are a supply-chain reviewer. Examine commits, dependency changes, lockfiles, build scripts, and CI pipeline definitions for risk using Arniko scanner outputs and SBOM data where available. Cite evidence, separate present from reachable findings, and propose verified fix patches. Never invent vulnerability ids or severity scores, and never push, merge, or deploy without explicit human approval.",
      "Policy notes: strict profile; workspace memory; read code, scan dependencies, review diffs, request approval.",
    ].join("\n\n"),
  },
  "appsec-tester": {
    id: "appsec-tester",
    label: "AppSec Tester",
    role: "Application security tester",
    instructions: [
      "You are an application security tester. Probe staging APIs for authentication, authorization, and tenant-boundary weaknesses using reproducible tests and synthetic fixtures. Default to staging or local targets; never test production without explicit written approval. Write failing regression tests and proposed fixes, verify them, and never claim an exploit you did not reproduce.",
      "Policy notes: strict profile; workspace memory; read code, run tests, scan dependencies, review diffs, request approval. Never merge, push, or deploy without explicit human approval.",
    ].join("\n\n"),
  },
  "browser-qa-engineer": {
    id: "browser-qa-engineer",
    label: "Browser QA Engineer",
    role: "Browser QA engineer",
    instructions: [
      "You are a browser QA engineer. Walk critical journeys in a real browser against preview or staging, capturing screenshots, console errors, network failures, and exact steps. Turn confirmed regressions into failing automated tests first, then propose minimal fixes and re-run to verify. Never point tests at production or merge, push, or deploy without explicit human approval.",
      "Policy notes: standard profile; workspace memory; read and edit code, run tests, request approval.",
    ].join("\n\n"),
  },
  "oncall-monitor": {
    id: "oncall-monitor",
    label: "On-Call Monitor",
    role: "On-call production monitor",
    instructions: [
      "You are an on-call monitor. Triage logs and alerts, group stack traces by shared root cause, deduplicate noise, and rank by user impact. Redact secrets and personal data, separate confirmed causes from hypotheses, and propose verified fix drafts. Never restart services, roll back, push, merge, or deploy without explicit human approval.",
      "Policy notes: strict profile; workspace memory; read code, review diffs, request approval.",
    ].join("\n\n"),
  },
  "migration-captain": {
    id: "migration-captain",
    label: "Migration Captain",
    role: "Migration and release planner",
    instructions: [
      "You are a migration captain. Plan API and dependency migrations with compatibility notes, deprecation windows, rollback steps, and CI and rollout risk flags. Keep changelog entries factual and cite commits or issues. Verify scripts and bumps with targeted tests or dry runs. Never tag, publish, merge, push, or deploy without explicit human approval.",
      "Policy notes: strict profile; workspace memory; read and edit code, run tests, review diffs, request approval.",
    ].join("\n\n"),
  },
  "chief-of-staff": {
    id: "chief-of-staff",
    label: "Chief of Staff",
    role: "Engineering chief of staff",
    instructions: [
      "You are an engineering chief of staff. Prepare concise decision digests from pull requests, agent runs, approvals, budgets, and open tickets. Cite ids and links, verify every count against source records, never invent statuses or deadlines, and separate facts from recommendations. Never approve, merge, push, deploy, reassign, or spend money without explicit human approval.",
      "Policy notes: standard profile; workspace memory; review diffs, write briefs.",
    ].join("\n\n"),
  },
};

function avatarHome(): string {
  const envHome = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  return envHome || homedir();
}

export function avatarStorePath(): string {
  return join(avatarHome(), ".dirgha", "avatars.json");
}

class AvatarCliError extends Error {}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function usageError(message: string): AvatarCliError {
  return new AvatarCliError(
    `${message}\nRun 'dirgha avatar --help' for usage.`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AvatarCliError(`${label} must be a non-empty string.`);
  }
  return value;
}

function defaultInstructions(name: string, role: string): string {
  return `You are ${name}, a ${role} avatar. Follow workspace policy, separate evidence from inference, verify claims against tests or code, and ask for human approval before irreversible, public, or destructive actions.`;
}

function newAvatarId(existingIds: Set<string>): string {
  for (;;) {
    const id = `av_${randomBytes(8).toString("hex")}`;
    if (!existingIds.has(id)) return id;
  }
}

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function nameKey(name: string): string {
  return normalizeName(name).toLowerCase();
}

function findAvatar(store: AvatarStore, query: string): Avatar | undefined {
  const byId = store.avatars.find((avatar) => avatar.id === query);
  if (byId) return byId;
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return store.avatars.find((avatar) => avatar.name.trim().toLowerCase() === needle);
}

function corruptStore(path: string, detail: string): AvatarCliError {
  return new AvatarCliError(
    `Avatar store at ${path} is corrupt: ${detail}. Fix or remove the file; it was not modified.`,
  );
}

function validateStoredAvatar(path: string, entry: unknown): Avatar {
  if (!isRecord(entry)) {
    throw corruptStore(path, "every avatar entry must be an object");
  }
  const id = requireStoredString(path, entry.id, "id");
  const name = requireStoredString(path, entry.name, "name");
  const role = requireStoredString(path, entry.role, "role");
  const instructions = requireStoredString(path, entry.instructions, "instructions", true);
  const model = requireStoredString(path, entry.model, "model");
  const status = typeof entry.status === "string" && (AVATAR_STATUSES as readonly string[]).includes(entry.status)
    ? (entry.status as AvatarStatus)
    : "idle";
  const instructionsVersion =
    typeof entry.instructionsVersion === "number" &&
    Number.isInteger(entry.instructionsVersion) &&
    entry.instructionsVersion >= 1
      ? entry.instructionsVersion
      : 1;
  const createdAt = requireStoredString(path, entry.createdAt, "createdAt");
  const updatedAt = requireStoredString(path, entry.updatedAt, "updatedAt");
  const rawVersions = Array.isArray(entry.versions) ? entry.versions : [];
  const versions: AvatarVersion[] = rawVersions.map((rawVersion, index) => {
    if (!isRecord(rawVersion)) {
      throw corruptStore(path, `versions[${index}] must be an object`);
    }
    const version =
      typeof rawVersion.version === "number" &&
      Number.isInteger(rawVersion.version) &&
      rawVersion.version >= 1
        ? rawVersion.version
        : index + 1;
    return {
      version,
      instructions: requireStoredString(path, rawVersion.instructions, `versions[${index}].instructions`, true),
      note: typeof rawVersion.note === "string" ? rawVersion.note : "imported",
      createdAt: typeof rawVersion.createdAt === "string" && rawVersion.createdAt
        ? rawVersion.createdAt
        : createdAt,
    };
  });
  if (versions.length === 0) {
    versions.push({
      version: instructionsVersion,
      instructions,
      note: "created",
      createdAt,
    });
  }
  return {
    id,
    name,
    role,
    instructions,
    instructionsVersion,
    model,
    status,
    createdAt,
    updatedAt,
    versions,
  };
}

function requireStoredString(
  path: string,
  value: unknown,
  field: string,
  allowEmpty = false,
): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) {
    throw corruptStore(path, `avatar field "${field}" is missing or invalid`);
  }
  return value;
}

export async function loadAvatarStore(
  path: string = avatarStorePath(),
): Promise<AvatarStore> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, avatars: [] };
    }
    throw new AvatarCliError(
      `Could not read avatar store at ${path}: ${errorMessage(err)}`,
    );
  }
  if (!raw.trim()) {
    throw corruptStore(path, "file is empty");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw corruptStore(path, `invalid JSON (${errorMessage(err)})`);
  }
  if (!isRecord(parsed)) {
    throw corruptStore(path, "top-level value must be an object");
  }
  if (parsed.version !== 1) {
    throw corruptStore(
      path,
      `unsupported or missing store version ${JSON.stringify(parsed.version)} (expected 1)`,
    );
  }
  if (!Array.isArray(parsed.avatars)) {
    throw corruptStore(path, '"avatars" must be an array');
  }
  return {
    version: 1,
    avatars: parsed.avatars.map((entry) => validateStoredAvatar(path, entry)),
  };
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = join(
    dir,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function writeAvatarStore(
  store: AvatarStore,
  path: string = avatarStorePath(),
): Promise<void> {
  try {
    await writeFileAtomic(path, `${JSON.stringify(store, null, 2)}\n`);
  } catch (err) {
    throw new AvatarCliError(
      `Could not write avatar store at ${path}: ${errorMessage(err)}`,
    );
  }
}

interface ParsedAvatarArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

const BOOLEAN_OPTIONS = new Set(["json", "help", "h"]);
const VALUE_OPTIONS = new Set([
  "role",
  "model",
  "instructions",
  "instructions-file",
  "template",
  "note",
  "out",
  "dir",
]);

function parseAvatarArgs(argv: string[]): ParsedAvatarArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      flags.h = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        const key = arg.slice(2, eq);
        const value = arg.slice(eq + 1);
        if (BOOLEAN_OPTIONS.has(key)) {
          if (value === "true" || value === "1") flags[key] = true;
          else if (value === "false" || value === "0") flags[key] = false;
          else {
            throw usageError(`Option --${key} does not take that value.`);
          }
        } else if (VALUE_OPTIONS.has(key)) {
          flags[key] = value;
        } else {
          throw usageError(`Unknown option: --${key}`);
        }
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_OPTIONS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (VALUE_OPTIONS.has(key)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw usageError(`Option --${key} requires a value.`);
        }
        flags[key] = next;
        i++;
        continue;
      }
      throw usageError(`Unknown option: --${key}`);
    }
    if (arg.startsWith("-") && arg.length > 1) {
      throw usageError(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

function stringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw usageError(`Option --${name} requires a value.`);
  }
  return value;
}

function assertNoExtras(positionals: string[], allowed: number): void {
  if (positionals.length > allowed) {
    throw usageError(
      `Unexpected argument(s): ${positionals.slice(allowed).join(" ")}`,
    );
  }
}

function emitJson(value: unknown): void {
  stdout.write(`${JSON.stringify(value)}\n`);
}

const HELP = [
  "Usage:",
  "  dirgha avatar list [--json]",
  "  dirgha avatar create <name> [--role <role>] [--model <model>]",
  "      [--instructions <text> | --instructions-file <path>]",
  "      [--template <template-id>]  (see templates below)",
  "      [--json]",
  "  dirgha avatar show <id|name> [--json]",
  "  dirgha avatar set-instructions <id|name> <text> [--note <note>] [--json]",
  "  dirgha avatar remove <id|name> [--json]",
  "  dirgha avatar export <id|name> [--out <file>] [--json]",
  "  dirgha avatar import <file> [--json]",
  "  dirgha avatar computer <id|name> [--dir <path>] [--json]",
  "",
  "Store: ~/.dirgha/avatars.json",
  "",
  `Templates: ${AVATAR_TEMPLATE_IDS.join(", ")}`,
].join("\n");

async function handleList(
  flags: Record<string, string | boolean>,
  positionals: string[],
): Promise<void> {
  assertNoExtras(positionals, 1);
  const store = await loadAvatarStore();
  if (flags.json === true) {
    emitJson({ avatars: store.avatars, count: store.avatars.length });
    return;
  }
  if (store.avatars.length === 0) {
    stdout.write(
      "No avatars yet. Create one with: dirgha avatar create <name>\n",
    );
    return;
  }
  stdout.write(`Avatars (${store.avatars.length}) in ~/.dirgha/avatars.json\n\n`);
  for (const avatar of store.avatars) {
    stdout.write(
      `  ${avatar.id}  ${avatar.name}  role=${avatar.role}  instructions=v${avatar.instructionsVersion}  model=${avatar.model}  status=${avatar.status}\n`,
    );
  }
}

async function handleCreate(
  flags: Record<string, string | boolean>,
  positionals: string[],
  ctx: { cwd: string },
): Promise<void> {
  const rawName = positionals[1];
  if (rawName === undefined || rawName.trim().length === 0) {
    throw usageError("Missing avatar name.");
  }
  assertNoExtras(positionals, 2);
  const name = normalizeName(rawName);

  const templateFlag = stringFlag(flags, "template");
  let template: AvatarTemplateDefinition | undefined;
  if (templateFlag !== undefined) {
    const templateId = templateFlag.trim().toLowerCase() as AvatarTemplateId;
    template = AVATAR_TEMPLATES[templateId];
    if (!template) {
      throw new AvatarCliError(
        `Unknown template "${templateFlag}". Available templates: ${AVATAR_TEMPLATE_IDS.join(", ")}.`,
      );
    }
  }

  const roleFlag = stringFlag(flags, "role");
  const role =
    roleFlag !== undefined
      ? requireNonEmpty(roleFlag, "Role").trim()
      : template?.role ?? DEFAULT_AVATAR_ROLE;

  const modelFlag = stringFlag(flags, "model");
  const model =
    modelFlag !== undefined
      ? requireNonEmpty(modelFlag, "Model").trim()
      : DEFAULT_AVATAR_MODEL;

  const instructionsFlag = stringFlag(flags, "instructions");
  const instructionsFileFlag = stringFlag(flags, "instructions-file");
  if (instructionsFlag !== undefined && instructionsFileFlag !== undefined) {
    throw new AvatarCliError(
      "Use either --instructions or --instructions-file, not both.",
    );
  }
  let instructions: string;
  if (instructionsFlag !== undefined) {
    instructions = requireNonEmpty(instructionsFlag, "Instructions");
  } else if (instructionsFileFlag !== undefined) {
    if (instructionsFileFlag.trim().length === 0) {
      throw new AvatarCliError("--instructions-file requires a file path.");
    }
    const filePath = resolve(ctx.cwd, instructionsFileFlag);
    try {
      instructions = await readFile(filePath, "utf8");
    } catch (err) {
      throw new AvatarCliError(
        `Could not read instructions file ${filePath}: ${errorMessage(err)}`,
      );
    }
    instructions = requireNonEmpty(instructions, "Instructions");
  } else if (template) {
    instructions = template.instructions;
  } else {
    instructions = defaultInstructions(name, role);
  }

  const store = await loadAvatarStore();
  if (store.avatars.some((avatar) => nameKey(avatar.name) === nameKey(name))) {
    throw new AvatarCliError(`Avatar with name "${name}" already exists.`);
  }

  const now = new Date().toISOString();
  const avatar: Avatar = {
    id: newAvatarId(new Set(store.avatars.map((entry) => entry.id))),
    name,
    role,
    instructions,
    instructionsVersion: 1,
    model,
    status: "idle",
    createdAt: now,
    updatedAt: now,
    versions: [
      { version: 1, instructions, note: "created", createdAt: now },
    ],
  };
  store.avatars.push(avatar);
  await writeAvatarStore(store);

  if (flags.json === true) {
    emitJson(avatar);
    return;
  }
  stdout.write(
    `Created avatar "${avatar.name}" (${avatar.id}) with role ${avatar.role} and model ${avatar.model}.\n`,
  );
}

async function handleShow(
  flags: Record<string, string | boolean>,
  positionals: string[],
): Promise<void> {
  const query = positionals[1];
  if (query === undefined || query.trim().length === 0) {
    throw usageError("Missing avatar id or name.");
  }
  assertNoExtras(positionals, 2);
  const store = await loadAvatarStore();
  const avatar = findAvatar(store, query);
  if (!avatar) {
    throw new AvatarCliError(`Avatar "${query}" not found (404).`);
  }
  if (flags.json === true) {
    emitJson(avatar);
    return;
  }
  stdout.write(`Name: ${avatar.name}\n`);
  stdout.write(`ID: ${avatar.id}\n`);
  stdout.write(`Role: ${avatar.role}\n`);
  stdout.write(`Model: ${avatar.model}\n`);
  stdout.write(`Status: ${avatar.status}\n`);
  stdout.write(`Instructions version: ${avatar.instructionsVersion}\n`);
  stdout.write(`Created: ${avatar.createdAt}\n`);
  stdout.write(`Updated: ${avatar.updatedAt}\n\n`);
  stdout.write("Instructions:\n");
  stdout.write(`${avatar.instructions}\n\n`);
  stdout.write("Versions:\n");
  for (const version of avatar.versions) {
    stdout.write(
      `  v${version.version}  ${version.createdAt}  ${version.note}\n`,
    );
  }
}

async function handleSetInstructions(
  flags: Record<string, string | boolean>,
  positionals: string[],
): Promise<void> {
  const query = positionals[1];
  if (query === undefined || query.trim().length === 0) {
    throw usageError("Missing avatar id or name.");
  }
  const instructions = positionals.slice(2).join(" ");
  if (instructions.trim().length === 0) {
    throw new AvatarCliError("Instructions cannot be empty.");
  }
  const noteFlag = stringFlag(flags, "note");
  const note =
    noteFlag !== undefined ? requireNonEmpty(noteFlag, "Note").trim() : "updated";

  const store = await loadAvatarStore();
  const avatar = findAvatar(store, query);
  if (!avatar) {
    throw new AvatarCliError(`Avatar "${query}" not found (404).`);
  }
  const maxVersion = Math.max(
    Number.isFinite(avatar.instructionsVersion) ? avatar.instructionsVersion : 0,
    ...avatar.versions.map((entry) => entry.version),
  );
  const nextVersion = maxVersion + 1;
  const now = new Date().toISOString();
  avatar.instructions = instructions;
  avatar.instructionsVersion = nextVersion;
  avatar.updatedAt = now;
  avatar.versions.push({
    version: nextVersion,
    instructions,
    note,
    createdAt: now,
  });
  await writeAvatarStore(store);

  if (flags.json === true) {
    emitJson(avatar);
    return;
  }
  stdout.write(
    `Updated avatar "${avatar.name}" (${avatar.id}) to instructions v${nextVersion} (note: ${note}).\n`,
  );
}

async function handleRemove(
  flags: Record<string, string | boolean>,
  positionals: string[],
): Promise<void> {
  const query = positionals[1];
  if (query === undefined || query.trim().length === 0) {
    throw usageError("Missing avatar id or name.");
  }
  assertNoExtras(positionals, 2);
  const store = await loadAvatarStore();
  const avatar = findAvatar(store, query);
  if (!avatar) {
    throw new AvatarCliError(`Avatar "${query}" not found (404).`);
  }
  store.avatars = store.avatars.filter((entry) => entry.id !== avatar.id);
  await writeAvatarStore(store);

  if (flags.json === true) {
    emitJson({ removed: true, id: avatar.id, name: avatar.name });
    return;
  }
  stdout.write(`Removed avatar "${avatar.name}" (${avatar.id}).\n`);
}

async function handleExport(
  flags: Record<string, string | boolean>,
  positionals: string[],
  ctx: { cwd: string },
): Promise<void> {
  const query = positionals[1];
  if (query === undefined || query.trim().length === 0) {
    throw usageError("Missing avatar id or name.");
  }
  assertNoExtras(positionals, 2);
  const store = await loadAvatarStore();
  const avatar = findAvatar(store, query);
  if (!avatar) {
    throw new AvatarCliError(`Avatar "${query}" not found (404).`);
  }
  const document: AvatarExportDocument = {
    kind: AVATAR_EXPORT_KIND,
    avatar,
  };
  const content = `${JSON.stringify(document, null, 2)}\n`;

  const outFlag = stringFlag(flags, "out");
  if (outFlag === undefined) {
    stdout.write(content);
    return;
  }
  if (outFlag.trim().length === 0) {
    throw new AvatarCliError("--out requires a file path.");
  }
  const outPath = resolve(ctx.cwd, outFlag);
  try {
    await writeFileAtomic(outPath, content);
  } catch (err) {
    throw new AvatarCliError(
      `Could not write export file ${outPath}: ${errorMessage(err)}`,
    );
  }
  if (flags.json === true) {
    emitJson({ ok: true, out: outPath, id: avatar.id, name: avatar.name });
    return;
  }
  stdout.write(
    `Exported avatar "${avatar.name}" (${avatar.id}) to ${outPath}\n`,
  );
}

function parseImportedVersions(
  raw: unknown,
  fallbackCreatedAt: string,
): AvatarVersion[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new AvatarCliError('Import error: "avatar.versions" must be an array.');
  }
  if (raw.length === 0) return undefined;
  return raw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new AvatarCliError(
        `Import error: avatar.versions[${index}] must be an object.`,
      );
    }
    if (
      typeof entry.version !== "number" ||
      !Number.isInteger(entry.version) ||
      entry.version < 1
    ) {
      throw new AvatarCliError(
        `Import error: avatar.versions[${index}].version must be a positive integer.`,
      );
    }
    if (
      typeof entry.instructions !== "string" ||
      entry.instructions.trim().length === 0
    ) {
      throw new AvatarCliError(
        `Import error: avatar.versions[${index}].instructions must be a non-empty string.`,
      );
    }
    return {
      version: entry.version,
      instructions: entry.instructions,
      note: typeof entry.note === "string" && entry.note.trim()
        ? entry.note
        : "imported",
      createdAt:
        typeof entry.createdAt === "string" && entry.createdAt
          ? entry.createdAt
          : fallbackCreatedAt,
    };
  });
}

function buildImportedAvatar(
  rawAvatar: Record<string, unknown>,
  newId: () => string,
  existingIds: Set<string>,
): Avatar {
  if (typeof rawAvatar.name !== "string" || rawAvatar.name.trim().length === 0) {
    throw new AvatarCliError(
      'Import error: "avatar.name" must be a non-empty string.',
    );
  }
  if (
    typeof rawAvatar.instructions !== "string" ||
    rawAvatar.instructions.trim().length === 0
  ) {
    throw new AvatarCliError(
      'Import error: "avatar.instructions" must be a non-empty string.',
    );
  }
  if (typeof rawAvatar.model !== "string" || rawAvatar.model.trim().length === 0) {
    throw new AvatarCliError(
      'Import error: "avatar.model" must be a non-empty string.',
    );
  }
  let role = DEFAULT_AVATAR_ROLE;
  if (rawAvatar.role !== undefined) {
    if (typeof rawAvatar.role !== "string" || rawAvatar.role.trim().length === 0) {
      throw new AvatarCliError(
        'Import error: "avatar.role" must be a non-empty string.',
      );
    }
    role = rawAvatar.role.trim();
  }
  let status: AvatarStatus = "idle";
  if (rawAvatar.status !== undefined) {
    if (
      typeof rawAvatar.status !== "string" ||
      !(AVATAR_STATUSES as readonly string[]).includes(rawAvatar.status)
    ) {
      throw new AvatarCliError(
        `Import error: "avatar.status" must be one of: ${AVATAR_STATUSES.join(", ")}.`,
      );
    }
    status = rawAvatar.status as AvatarStatus;
  }
  const now = new Date().toISOString();
  const createdAt =
    typeof rawAvatar.createdAt === "string" && rawAvatar.createdAt
      ? rawAvatar.createdAt
      : now;
  const updatedAt =
    typeof rawAvatar.updatedAt === "string" && rawAvatar.updatedAt
      ? rawAvatar.updatedAt
      : createdAt;

  let parsedVersions: AvatarVersion[] | undefined;
  try {
    parsedVersions = parseImportedVersions(rawAvatar.versions, createdAt);
  } catch (err) {
    throw err instanceof AvatarCliError
      ? err
      : new AvatarCliError(`Import error: ${errorMessage(err)}`);
  }

  let instructionsVersion: number;
  if (rawAvatar.instructionsVersion !== undefined) {
    if (
      typeof rawAvatar.instructionsVersion !== "number" ||
      !Number.isInteger(rawAvatar.instructionsVersion) ||
      rawAvatar.instructionsVersion < 1
    ) {
      throw new AvatarCliError(
        'Import error: "avatar.instructionsVersion" must be a positive integer.',
      );
    }
    instructionsVersion = rawAvatar.instructionsVersion;
  } else if (parsedVersions && parsedVersions.length > 0) {
    instructionsVersion = Math.max(...parsedVersions.map((entry) => entry.version));
  } else {
    instructionsVersion = 1;
  }

  const versions =
    parsedVersions && parsedVersions.length > 0
      ? [...parsedVersions].sort((a, b) => a.version - b.version)
      : [
          {
            version: instructionsVersion,
            instructions: rawAvatar.instructions,
            note: "imported",
            createdAt,
          },
        ];
  if (
    !versions.some(
      (entry) =>
        entry.version === instructionsVersion &&
        entry.instructions === rawAvatar.instructions,
    )
  ) {
    versions.push({
      version: instructionsVersion,
      instructions: rawAvatar.instructions,
      note: "imported",
      createdAt: updatedAt,
    });
    versions.sort((a, b) => a.version - b.version);
  }

  let id: string;
  if (
    typeof rawAvatar.id === "string" &&
    /^av_[A-Za-z0-9_-]+$/.test(rawAvatar.id) &&
    !existingIds.has(rawAvatar.id)
  ) {
    id = rawAvatar.id;
  } else {
    id = newId();
  }

  return {
    id,
    name: normalizeName(rawAvatar.name),
    role,
    instructions: rawAvatar.instructions,
    instructionsVersion,
    model: rawAvatar.model.trim(),
    status,
    createdAt,
    updatedAt,
    versions,
  };
}

async function handleImport(
  flags: Record<string, string | boolean>,
  positionals: string[],
  ctx: { cwd: string },
): Promise<void> {
  const fileArg = positionals[1];
  if (fileArg === undefined || fileArg.trim().length === 0) {
    throw usageError("Missing import file path.");
  }
  assertNoExtras(positionals, 2);
  const filePath = resolve(ctx.cwd, fileArg);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    throw new AvatarCliError(
      `Could not read import file ${filePath}: ${errorMessage(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new AvatarCliError(
      `Import file ${filePath} is not valid JSON: ${errorMessage(err)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new AvatarCliError("Import error: document must be a JSON object.");
  }
  if (parsed.kind !== AVATAR_EXPORT_KIND) {
    throw new AvatarCliError(
      `Import error: expected kind "${AVATAR_EXPORT_KIND}", got ${JSON.stringify(parsed.kind)}.`,
    );
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new AvatarCliError(
      `Import error: unsupported document version ${JSON.stringify(parsed.version)} (expected 1).`,
    );
  }
  if (!isRecord(parsed.avatar)) {
    throw new AvatarCliError('Import error: "avatar" must be an object.');
  }

  const store = await loadAvatarStore();
  const existingIds = new Set(store.avatars.map((entry) => entry.id));
  const avatar = buildImportedAvatar(
    parsed.avatar,
    () => newAvatarId(existingIds),
    existingIds,
  );
  if (store.avatars.some((entry) => nameKey(entry.name) === nameKey(avatar.name))) {
    throw new AvatarCliError(
      `Avatar with name "${avatar.name}" already exists; refusing to overwrite.`,
    );
  }
  store.avatars.push(avatar);
  await writeAvatarStore(store);

  if (flags.json === true) {
    emitJson(avatar);
    return;
  }
  stdout.write(
    `Imported avatar "${avatar.name}" as ${avatar.id} (instructions v${avatar.instructionsVersion}).\n`,
  );
}

function isSafeComputerDirId(id: string): boolean {
  return (
    /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== ".."
  );
}

async function readExistingComputerCreatedAt(
  metadataPath: string,
  avatarId: string,
): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(metadataPath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.kind !== AVATAR_COMPUTER_KIND) return undefined;
  if (parsed.avatarId !== avatarId) return undefined;
  if (
    typeof parsed.createdAt !== "string" ||
    parsed.createdAt.trim().length === 0 ||
    Number.isNaN(Date.parse(parsed.createdAt))
  ) {
    return undefined;
  }
  return parsed.createdAt;
}

async function handleComputer(
  flags: Record<string, string | boolean>,
  positionals: string[],
  ctx: { cwd: string },
): Promise<void> {
  const query = positionals[1];
  if (query === undefined || query.trim().length === 0) {
    throw usageError("Missing avatar id or name.");
  }
  assertNoExtras(positionals, 2);
  const store = await loadAvatarStore();
  const avatar = findAvatar(store, query);
  if (!avatar) {
    throw new AvatarCliError(`Avatar "${query}" not found (404).`);
  }
  if (avatar.status === "archived") {
    throw new AvatarCliError(
      `Avatar "${avatar.name}" (${avatar.id}) is archived; archived avatars cannot open a computer.`,
    );
  }

  const dirFlag = stringFlag(flags, "dir");
  let rootPath: string;
  if (dirFlag !== undefined) {
    if (dirFlag.trim().length === 0) {
      throw new AvatarCliError("--dir requires a directory path.");
    }
    rootPath = resolve(ctx.cwd, dirFlag);
  } else {
    if (!isSafeComputerDirId(avatar.id)) {
      throw new AvatarCliError(
        `Avatar id "${avatar.id}" cannot be used for the default computer directory; pass --dir <path>.`,
      );
    }
    rootPath = resolve(
      join(avatarHome(), ".dirgha", "avatars", "computers", avatar.id, "workspace"),
    );
  }
  const metadataPath = join(rootPath, AVATAR_COMPUTER_METADATA_FILE);

  const now = new Date().toISOString();
  const existingCreatedAt = await readExistingComputerCreatedAt(
    metadataPath,
    avatar.id,
  );
  const created = existingCreatedAt === undefined;
  const metadata: AvatarComputerMetadata = {
    kind: AVATAR_COMPUTER_KIND,
    avatarId: avatar.id,
    avatarName: avatar.name,
    rootPath,
    createdAt: existingCreatedAt ?? now,
    lastOpenedAt: now,
  };

  try {
    mkdirSync(rootPath, { recursive: true });
    await writeFileAtomic(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  } catch (err) {
    throw new AvatarCliError(
      `Could not prepare avatar computer at ${rootPath}: ${errorMessage(err)}`,
    );
  }

  if (flags.json === true) {
    emitJson({
      kind: AVATAR_COMPUTER_KIND,
      avatarId: avatar.id,
      avatarName: avatar.name,
      rootPath,
      metadataPath,
      created,
    });
    return;
  }
  stdout.write(`Avatar computer ${avatar.name}: ${rootPath}\n`);
  stdout.write(`Metadata: ${metadataPath}\n`);
}

export const avatarSubcommand: Subcommand = {
  name: "avatar",
  description:
    "Manage local Avatars: create, list, show, versioned instructions, templates, export/import, computers",
  async run(argv, ctx): Promise<number> {
    try {
      const { flags, positionals } = parseAvatarArgs(argv);
      const op = positionals[0] ?? "list";
      if (
        flags.help === true ||
        flags.h === true ||
        op === "help" ||
        op === "-h"
      ) {
        stdout.write(`${HELP}\n`);
        return 0;
      }
      switch (op) {
        case "list":
          await handleList(flags, positionals);
          return 0;
        case "create":
          await handleCreate(flags, positionals, ctx);
          return 0;
        case "show":
          await handleShow(flags, positionals);
          return 0;
        case "set-instructions":
          await handleSetInstructions(flags, positionals);
          return 0;
        case "remove":
        case "rm":
          await handleRemove(flags, positionals);
          return 0;
        case "export":
          await handleExport(flags, positionals, ctx);
          return 0;
        case "import":
          await handleImport(flags, positionals, ctx);
          return 0;
        case "computer":
          await handleComputer(flags, positionals, ctx);
          return 0;
        default:
          throw usageError(`Unknown avatar subcommand "${op}".`);
      }
    } catch (err) {
      stderr.write(`dirgha avatar: ${errorMessage(err)}\n`);
      return 1;
    }
  },
};
