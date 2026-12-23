import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSkills } from '../loader.js';
import { scanSkillBody } from '../../security/skill-scanner.js';

const BUILTIN_NAMES = [
  'deepseek-worker-briefing',
  'llm-training-and-inference',
  'multi-agent-coordinator',
  'research-with-citations',
  'strict-diff-reviewer',
  'ui-ux-polish-audit',
];

const tempDirs: string[] = [];

async function emptyDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dirgha-builtin-skills-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function loadBuiltins(): Promise<Awaited<ReturnType<typeof loadSkills>>> {
  // Point both roots at an empty sandbox so the only possible source is
  // the package-level `skills/` directory.
  const sandbox = await emptyDir();
  return loadSkills({ cwd: sandbox, userHome: sandbox });
}

describe('built-in skills', () => {
  it('loads all bundled packs from the package root', async () => {
    const skills = await loadBuiltins();
    const builtins = skills.filter(skill => skill.source === 'builtin');

    expect(builtins.map(skill => skill.meta.name).sort()).toEqual(BUILTIN_NAMES);
    expect(skills).toHaveLength(BUILTIN_NAMES.length);

    for (const skill of builtins) {
      expect(skill.meta.description.length).toBeGreaterThan(0);
      expect(skill.meta.version).toBe('1.0.0');
      expect(skill.meta.platforms).toEqual(['cli', 'daemon', 'gateway', 'acp']);
      expect(skill.meta.triggers?.keywords?.length).toBeGreaterThan(0);
      expect(skill.body.length).toBeGreaterThan(0);
      expect(skill.path.endsWith('SKILL.md')).toBe(true);
    }
  });

  it('lets a project-local skill override a builtin with the same name', async () => {
    const sandbox = await emptyDir();
    const home = join(sandbox, 'home');
    const projectSkill = join(sandbox, '.dirgha', 'skills', 'multi-agent-coordinator');
    await mkdir(projectSkill, { recursive: true });
    await mkdir(home, { recursive: true });
    await writeFile(
      join(projectSkill, 'SKILL.md'),
      [
        '---',
        'name: multi-agent-coordinator',
        'description: project-local override used by the builtin skills test',
        'version: 9.9.9',
        '---',
        '',
        'Project-local body.',
        '',
      ].join('\n'),
      'utf8',
    );

    const skills = await loadSkills({ cwd: sandbox, userHome: home });
    const hit = skills.find(skill => skill.meta.name === 'multi-agent-coordinator');

    expect(hit).toBeDefined();
    expect(hit?.source).toBe('project');
    expect(hit?.meta.description).toContain('project-local override');
    expect(hit?.meta.version).toBe('9.9.9');
    expect(hit?.body).toContain('Project-local body.');
  });

  it('omits builtins when includeBuiltin is false', async () => {
    const sandbox = await emptyDir();
    const skills = await loadSkills({ cwd: sandbox, userHome: sandbox, includeBuiltin: false });

    expect(skills).toEqual([]);
  });

  it('scans every built-in skill as a clean allow with no findings', async () => {
    const skills = await loadBuiltins();
    const builtins = skills.filter(skill => skill.source === 'builtin');

    expect(builtins).toHaveLength(BUILTIN_NAMES.length);
    for (const skill of builtins) {
      const scan = scanSkillBody(skill.body, skill.meta);
      expect(scan, `${skill.meta.name} must scan clean`).toEqual({
        verdict: 'allow',
        score: 0,
        findings: [],
      });
    }
  });
});
