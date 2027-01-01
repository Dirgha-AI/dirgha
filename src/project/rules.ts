/**
 * Project-local scoped rules (`.dirgha/rules/*.md`).
 *
 * Frontmatter: `id`, `description`, `globs` (or `paths`), `activation`
 * (`always` | `manual` | `model-decided`). `resolveRules` returns rules
 * applicable to a file path, honouring the activation gate so manual and
 * model-decided rules never activate implicitly.
 */

import {
  getString,
  getStringList,
  parseFrontmatter,
} from "./frontmatter.js";
import { matchesAnyGlob, normalizeRepoPath } from "./glob.js";
import {
  createNodeProjectFs,
  type ProjectFs,
} from "./project-fs.js";

export const RULES_DIR = ".dirgha/rules";

/** Rule files may nest at most this many directories below a rules dir. */
export const MAX_RULE_DEPTH = 3;

export type RuleActivation = "always" | "manual" | "model-decided";

const ACTIVATIONS: readonly RuleActivation[] = [
  "always",
  "manual",
  "model-decided",
];

export interface Rule {
  id: string;
  description: string;
  globs: string[];
  activation: RuleActivation;
  body: string;
  path: string;
  /** Subdirectory whose files the rule governs; absent for repo-root rules. */
  directory?: string;
}

export interface RuleIssue {
  path: string;
  message: string;
}

export interface RuleLoadResult {
  rules: Rule[];
  issues: RuleIssue[];
}

export interface ParseRuleResult {
  rule?: Rule;
  issues: string[];
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function parseRule(path: string, text: string): ParseRuleResult {
  const parsed = parseFrontmatter(text);
  if (!parsed.ok) return { issues: [parsed.error] };
  const data = parsed.data;
  const issues: string[] = [];

  const id = getString(data, "id")?.trim() ?? "";
  if (!id) issues.push("id is required");
  else if (!SLUG.test(id)) {
    issues.push("id must match [A-Za-z0-9][A-Za-z0-9._-]*");
  }

  const description = getString(data, "description")?.trim() ?? "";
  if (!description) issues.push("description is required");

  const globs = getStringList(data, "globs") ?? getStringList(data, "paths");
  if (globs === undefined) issues.push("globs is required");
  else if (globs.length === 0) issues.push("globs must list at least one path glob");

  const activationRaw = getString(data, "activation")?.trim() ?? "";
  if (!activationRaw) issues.push("activation is required");
  else if (!ACTIVATIONS.includes(activationRaw as RuleActivation)) {
    issues.push(`activation must be one of: ${ACTIVATIONS.join(", ")}`);
  }

  const body = parsed.body.trim();
  if (!body) issues.push("body is required");

  if (issues.length > 0) return { issues };
  return {
    rule: {
      id,
      description,
      globs: globs ?? [],
      activation: activationRaw as RuleActivation,
      body,
      path,
    },
    issues: [],
  };
}

export interface LoadRulesOptions {
  cwd?: string;
  fs?: ProjectFs;
  directory?: string;
}

interface RuleSource {
  /** Subdirectory the rule dir sits in, "" for the repo-root rules dir. */
  scope: string;
  path: string;
  /** Directory levels below the rule dir (0 = directly inside it). */
  depth: number;
}

/**
 * Every rules directory in the repo: the root one plus `<subdir>/.dirgha/rules`
 * (subdirectory rules govern only files under their own subdirectory).
 */
async function ruleSources(
  fs: ProjectFs,
  baseDir: string,
): Promise<RuleSource[]> {
  const found = (await fs.listDirs?.("")) ?? [];
  const dirs = found
    .filter((entry) => entry === baseDir || entry.endsWith(`/${baseDir}`))
    .sort();
  const sources: RuleSource[] = [];
  for (const dir of dirs.length > 0 ? dirs : [baseDir]) {
    const scope = dir === baseDir ? "" : dir.slice(0, -(baseDir.length + 1));
    for (const path of await fs.listFiles(dir)) {
      if (!path.endsWith(".md")) continue;
      const depth = path.slice(dir.length + 1).split("/").length - 1;
      sources.push({ scope, path, depth });
    }
  }
  return sources;
}

export async function loadRules(
  options: LoadRulesOptions = {},
): Promise<RuleLoadResult> {
  const cwd = options.cwd ?? process.cwd();
  const fs = options.fs ?? createNodeProjectFs(cwd);
  const dir = options.directory ?? RULES_DIR;
  const sources = await ruleSources(fs, dir);
  const rules: Rule[] = [];
  const issues: RuleIssue[] = [];
  const seen = new Map<string, string>();

  for (const { scope, path, depth } of sources) {
    if (depth > MAX_RULE_DEPTH) {
      issues.push({
        path,
        message: `nesting is limited to ${MAX_RULE_DEPTH} directory levels below ${dir}`,
      });
      continue;
    }
    const text = await fs.readText(path);
    if (text === null) {
      issues.push({ path, message: "file could not be read" });
      continue;
    }
    const result = parseRule(path, text);
    for (const message of result.issues) issues.push({ path, message });
    if (!result.rule) continue;
    if (scope) result.rule.directory = scope;
    const prior = seen.get(result.rule.id);
    if (prior) {
      issues.push({
        path,
        message: `duplicate id "${result.rule.id}" (already defined in ${prior})`,
      });
      continue;
    }
    seen.set(result.rule.id, path);
    rules.push(result.rule);
  }
  rules.sort((a, b) => a.id.localeCompare(b.id));
  issues.sort((a, b) => a.path.localeCompare(b.path) || a.message.localeCompare(b.message));
  return { rules, issues };
}

function underRuleDirectory(rule: Rule, filePath: string): boolean {
  if (!rule.directory) return true;
  return (
    filePath === rule.directory ||
    filePath.startsWith(`${rule.directory}/`)
  );
}

function ruleMatches(rule: Rule, filePath: string): boolean {
  if (!underRuleDirectory(rule, filePath)) return false;
  if (!rule.directory) return matchesAnyGlob(filePath, rule.globs);
  // A subdirectory rule's globs may be written relative to its directory.
  const relative = filePath.slice(rule.directory.length + 1);
  return (
    matchesAnyGlob(relative, rule.globs) ||
    matchesAnyGlob(filePath, rule.globs)
  );
}

/** All rules whose globs match the path, regardless of activation mode. */
export function rulesMatchingPath(
  rules: readonly Rule[],
  filePath: string,
): Rule[] {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return [];
  return rules
    .filter((rule) => ruleMatches(rule, normalized))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export interface RuleResolveOptions {
  /** Explicitly activate `manual` rules matching the path. */
  includeManual?: boolean;
  /** Activate `model-decided` rules (model asked for them). */
  includeModelDecided?: boolean;
  /** Specific manual rule ids to activate without enabling all manual rules. */
  manualIds?: readonly string[];
  /** Specific model-decided rule ids to activate. */
  modelDecidedIds?: readonly string[];
}

/** Applicable rules for a file path under the activation gate. */
export function resolveRules(
  rules: readonly Rule[],
  filePath: string,
  options: RuleResolveOptions = {},
): Rule[] {
  const manualIds = new Set(options.manualIds ?? []);
  const modelIds = new Set(options.modelDecidedIds ?? []);
  return rulesMatchingPath(rules, filePath).filter((rule) => {
    if (rule.activation === "always") return true;
    if (rule.activation === "manual") {
      return options.includeManual === true || manualIds.has(rule.id);
    }
    return options.includeModelDecided === true || modelIds.has(rule.id);
  });
}

export function renderRulesContext(rules: readonly Rule[]): string {
  if (rules.length === 0) return "";
  const parts = rules.map(
    (rule) =>
      `### ${rule.id} (${rule.activation})\n${rule.description}\nscope: ${rule.globs.join(", ")}\n\n${rule.body}`,
  );
  return `<scoped_rules>\n${parts.join("\n\n---\n\n")}\n</scoped_rules>\n`;
}
