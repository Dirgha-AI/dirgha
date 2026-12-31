/**
 * Skill discovery and loading.
 *
 * Skills are markdown files with YAML frontmatter. They are loaded from
 * four source roots in precedence order (later wins):
 *   1. <package>/skills/**<slash>SKILL.md      (built-in, always present)
 *   2. node_modules/dirgha-skill-*              (npm-distributed)
 *   3. ~/.dirgha/skills/**<slash>SKILL.md       (user-global)
 *   4. <cwd>/.dirgha/skills/**<slash>SKILL.md   (project-local)
 *
 * Frontmatter is a simple key: value dialect (no nested structures).
 * The body below the closing `---` is the skill content injected into
 * the agent as a user message when the skill matches.
 */

import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isCleanMode } from '../cli/clean-mode.js';

export type SkillPlatform = 'cli' | 'daemon' | 'gateway' | 'acp';

export interface SkillMeta {
  name: string;
  description: string;
  version?: string;
  platforms?: SkillPlatform[];
  triggers?: { keywords?: string[]; filePatterns?: string[] };
  related?: string[];
}

export interface Skill {
  meta: SkillMeta;
  body: string;
  path: string;
  source: 'builtin' | 'project' | 'user' | 'package';
}

export interface LoadSkillsOptions {
  cwd?: string;
  userHome?: string;
  packageRoots?: string[];
  /**
   * Load the skills bundled at the package root (`<package>/skills`).
   * Defaults to true; set false to get only project/user/package skills,
   * which keeps callers that need a strictly empty sandbox deterministic.
   */
  includeBuiltin?: boolean;
  /**
   * Clean mode: skip every skill root (user, project, package, builtin).
   * Defaults to the `DIRGHA_CLEAN` environment flag.
   */
  clean?: boolean;
}

/**
 * Locate the bundled skill pack directory.
 *
 * `import.meta.url` points at this module in both environments:
 *   - src/skills/loader.ts under vitest -> `<repo>/skills`
 *   - dist/skills/loader.js after tsc   -> `<package>/skills`
 *
 * The extra candidates make the lookup resilient to a flat bundler layout
 * or a package that copies dist one level deeper.
 */
function resolveBuiltinSkillsRoot(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const relative of ['../../skills', '../skills', '../../../skills']) {
    const candidate = join(here, relative);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Project-level compatibility roots other agent tools read. Losing to
 * `.dirgha/skills` on a name clash keeps Dirgha's own root authoritative.
 */
const COMPAT_SKILL_ROOTS = ['.agents/skills', '.claude/skills'];

export async function loadSkills(opts: LoadSkillsOptions = {}): Promise<Skill[]> {
  if (opts.clean ?? isCleanMode()) return [];
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.userHome ?? homedir();
  const packageRoots = opts.packageRoots ?? [];
  const includeBuiltin = opts.includeBuiltin ?? true;

  const builtinRoot = includeBuiltin ? resolveBuiltinSkillsRoot() : undefined;
  const builtinSkills = builtinRoot ? await discover(builtinRoot, 'builtin') : [];
  const projectSkills = await discover(join(cwd, '.dirgha', 'skills'), 'project');
  const compatSkills = (await Promise.all(
    COMPAT_SKILL_ROOTS.map(root => discover(join(cwd, root), 'project')),
  )).flat();
  const userSkills = await discover(join(home, '.dirgha', 'skills'), 'user');
  const userCompatSkills = (await Promise.all(
    COMPAT_SKILL_ROOTS.map(root => discover(join(home, root), 'user')),
  )).flat();
  const packageSkills = (await Promise.all(packageRoots.map(root => discover(root, 'package')))).flat();

  const byName = new Map<string, Skill>();
  for (const skill of [...builtinSkills, ...packageSkills, ...userCompatSkills, ...userSkills, ...compatSkills, ...projectSkills]) {
    byName.set(skill.meta.name, skill);
  }
  return [...byName.values()];
}

async function discover(root: string, source: Skill['source']): Promise<Skill[]> {
  const exists = await stat(root).then(s => s.isDirectory()).catch(() => false);
  if (!exists) return [];
  const out: Skill[] = [];
  await walk(root, async abs => {
    if (!abs.endsWith('/SKILL.md') && !abs.endsWith('SKILL.md')) return;
    const text = await readFile(abs, 'utf8').catch(() => undefined);
    if (!text) return;
    const parsed = parseSkill(text, abs, source);
    if (parsed) out.push(parsed);
  });
  return out;
}

async function walk(dir: string, onFile: (abs: string) => Promise<void>): Promise<void> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    const abs = join(dir, name);
    const info = await stat(abs).catch(() => undefined);
    if (!info) continue;
    if (info.isDirectory()) await walk(abs, onFile);
    else if (info.isFile()) await onFile(abs);
  }
}

export function parseSkill(text: string, path: string, source: Skill['source']): Skill | undefined {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return undefined;
  const meta = parseFrontmatter(match[1]);
  if (!meta.name || !meta.description) return undefined;
  return {
    meta: meta as SkillMeta,
    body: match[2].trim(),
    path,
    source,
  };
}

/**
 * Two-level YAML-lite frontmatter parser. Supports:
 *   - top-level scalars: `key: value` (string), `key: [a, b]` (inline array)
 *   - top-level objects: `key:\n  sub: value\n  sub2: [x, y]` (one level deep)
 *
 * Nested arrays of objects, anchors, refs, multi-line strings — not
 * supported; SKILL.md frontmatter is intentionally tiny.
 */
function parseFrontmatter(raw: string): Partial<SkillMeta> {
  const out: Record<string, unknown> = {};
  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) { i++; continue; }
    // Skip indented lines at the top level — they belong to the
    // previous key and were consumed in the nested branch below.
    if (line.startsWith('  ') || line.startsWith('\t')) { i++; continue; }
    const idx = line.indexOf(':');
    if (idx < 0) { i++; continue; }
    const key = line.slice(0, idx).trim();
    const after = line.slice(idx + 1).trim();
    if (after.length > 0) {
      out[key] = parseValue(after);
      i++;
      continue;
    }
    // Empty value → consume indented child lines as a nested object.
    const nested: Record<string, unknown> = {};
    i++;
    while (i < lines.length && (lines[i].startsWith('  ') || lines[i].startsWith('\t'))) {
      const child = lines[i].replace(/^[\t ]+/, '');
      if (!child.trim() || child.startsWith('#')) { i++; continue; }
      const cidx = child.indexOf(':');
      if (cidx < 0) { i++; continue; }
      const ckey = child.slice(0, cidx).trim();
      const cval = child.slice(cidx + 1).trim();
      nested[ckey] = parseValue(cval);
      i++;
    }
    out[key] = nested;
  }
  return out as Partial<SkillMeta>;
}

function parseValue(v: string): unknown {
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  if (v.startsWith('"') && v.endsWith('"')) {
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }
  return v;
}
