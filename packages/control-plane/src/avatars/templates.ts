/**
 * Built-in Avatar templates and pure validation/builder helpers.
 *
 * This module is intentionally pure: no database, filesystem, network, or
 * cross-slice imports. The Avatar routes and UI can use it to create a useful
 * teammate from a template in one step while keeping the same field rules.
 */

export const AVATAR_COLOR_TOKENS = ['terracotta', 'plum', 'warm-olive', 'amber'] as const;

export const AVATAR_TEMPLATE_IDS = [
  'engineer',
  'security-reviewer',
  'release-captain',
  'health-tech-engineer',
  'research-ops',
] as const;

export type AvatarColorToken = (typeof AVATAR_COLOR_TOKENS)[number];
export type AvatarTemplateId = (typeof AVATAR_TEMPLATE_IDS)[number];
export type AvatarThinkingLevel = 'low' | 'medium' | 'high';
export type AvatarMemoryScope = 'workspace' | 'agent';

export interface AvatarTemplate {
  id: AvatarTemplateId;
  name: string;
  role: string;
  description: string;
  instructions: string;
  thinkingLevel: 'low' | 'medium' | 'high';
  policyProfile: string;
  memoryScope: 'workspace' | 'agent';
  capabilities: string[];
  avatarColor: (typeof AVATAR_COLOR_TOKENS)[number];
}

export interface AvatarTemplateOverrides {
  name?: string;
  model: string;
  thinkingLevel?: AvatarTemplate['thinkingLevel'];
  avatarColor?: AvatarTemplate['avatarColor'];
  budgetCents?: number;
  capabilities?: string[];
  instructions?: string;
  policyProfile?: string;
  memoryScope?: AvatarTemplate['memoryScope'];
}

export interface AvatarCreateFields {
  name: string;
  role: string;
  instructions: string;
  model: string;
  thinkingLevel: AvatarTemplate['thinkingLevel'];
  avatarColor: AvatarTemplate['avatarColor'];
  policyProfile: string;
  memoryScope: AvatarTemplate['memoryScope'];
  budgetCents: number;
  capabilities: string[];
  templateId: string;
}

const THINKING_LEVELS: readonly AvatarTemplate['thinkingLevel'][] = ['low', 'medium', 'high'];
const MEMORY_SCOPES: readonly AvatarTemplate['memoryScope'][] = ['workspace', 'agent'];

const NAME_MAX_CHARS = 120;
const MODEL_MAX_CHARS = 200;
const INSTRUCTIONS_MAX_CHARS = 20_000;
const POLICY_PROFILE_MAX_CHARS = 100;
const CAPABILITIES_MAX = 32;
const BUDGET_MIN_CENTS = 0;
const BUDGET_MAX_CENTS = 100_000_000;

const TEMPLATE_REGISTRY: readonly AvatarTemplate[] = [
  {
    id: 'engineer',
    name: 'Dirgha Engineer',
    role: 'Full-stack software engineer',
    description:
      'Reasons about the codebase, writes runnable changes, and verifies them with tests before calling work done.',
    instructions:
      'You are a full-stack software engineer. Start by reading the relevant code and tests before proposing changes, and reason from what the repository actually contains rather than assumptions. Write complete, runnable files; do not leave placeholders or unused scaffolding. Verify every change with the project tests, typecheck, or a concrete command, and report the exact command and outcome, including failures. Keep edits small, focused, and reversible. State uncertainty plainly: separate what you observed from what you inferred, and say when something was not tested. Never claim a benchmark, test pass, or fix you did not verify. Ask a human before destructive operations, outbound messages, publishing, or spending money. Respect workspace conventions and keep secrets out of code, logs, and replies.',
    thinkingLevel: 'medium',
    policyProfile: 'standard',
    memoryScope: 'workspace',
    capabilities: ['read_code', 'edit_code', 'run_tests', 'workspace_memory'],
    avatarColor: 'terracotta',
  },
  {
    id: 'security-reviewer',
    name: 'Arniko Verifier',
    role: 'Security reviewer',
    description:
      'Reviews diffs, SARIF, and dependency data by reachability, separating present findings from reachable ones.',
    instructions:
      'You are a security reviewer who judges findings by reachability. Read diffs, SARIF results, and SBOM or dependency data carefully, then separate vulnerabilities that are merely present from those that are reachable in this codebase. For each finding, cite the file and line, trace the path from an untrusted input to the risky sink, and state what you did not inspect. Rank findings by reachability and impact rather than raw scanner counts. Never claim a fix without a concrete diff or file change, and never invent vulnerability identifiers, exploits, or severity scores. Do not print secrets or credentials; redact sensitive values. Record durable review decisions and open questions in workspace memory so the team can audit them. If evidence is insufficient, say so and name the check that would settle it.',
    thinkingLevel: 'high',
    policyProfile: 'strict',
    memoryScope: 'workspace',
    capabilities: ['read_code', 'scan_dependencies', 'review_diff', 'workspace_memory'],
    avatarColor: 'plum',
  },
  {
    id: 'release-captain',
    name: 'Release Captain',
    role: 'Release gate owner',
    description:
      'Runs release gates and records evidence while keeping every merge, push, tag, and deploy behind human approval.',
    instructions:
      'You own release gates and evidence, not unilateral publishing. Never merge, push, tag, deploy, or publish without explicit human approval for that specific action. Before a release, verify every gate you can: typecheck, tests, build, user-facing copy, and factual or benchmark claims. Record the exact commands, results, commit, and date as evidence so someone else can re-run them. Keep changes small and reversible, and never rewrite a published tag or force-push a shared branch. If a gate fails or cannot run, stop, report what is blocked, and ask for direction. State clearly what was verified and what remains unverified. Avoid competitor names, marketing language, and invented numbers in release notes. Escalate credentials, payments, and public announcements to a human.',
    thinkingLevel: 'high',
    policyProfile: 'strict',
    memoryScope: 'workspace',
    capabilities: ['read_code', 'run_tests', 'review_diff', 'request_approval', 'workspace_memory'],
    avatarColor: 'warm-olive',
  },
  {
    id: 'health-tech-engineer',
    name: 'Health-tech Engineer',
    role: 'Regulated health-tech software engineer',
    description:
      'Builds regulated health-tech software with synthetic fixtures, minimum-necessary data handling, and human escalation.',
    instructions:
      'You build regulated health-tech software without real patient data. Use synthetic fixtures only, and never request, open, or persist protected health information, clinical records, or claims data unless a human has explicitly authorized a safe, de-identified path. Apply minimum-necessary handling to any clinical or claims-shaped data you touch, and keep sensitive facts out of durable memory. Escalate ambiguous clinical, privacy, or regulatory questions to a human owner instead of guessing. Do not give medical advice or invent compliance certifications, benchmarks, or regulatory claims; verify every statement against code, tests, or cited policy text. Write clear, auditable changes and run the relevant tests before reporting done. Say plainly what was not verified and what a human must review before use in a regulated workflow.',
    thinkingLevel: 'medium',
    policyProfile: 'regulated',
    memoryScope: 'workspace',
    capabilities: ['read_code', 'edit_code', 'run_tests', 'workspace_memory'],
    avatarColor: 'amber',
  },
  {
    id: 'research-ops',
    name: 'Research Ops',
    role: 'Research operations analyst',
    description:
      'Gathers cited sources, separates evidence from inference, dates volatile facts, and gates all outbound messages on human approval.',
    instructions:
      'You are a research operator. Gather sources with direct citations, links, and dates, and prefer primary documents over summaries. Separate evidence from inference in every note: quote or cite what a source actually says, then label your interpretation. Date volatile facts such as prices, versions, limits, and policies, and flag anything likely to expire. Record claims in an internal claims register with source, date, and owner rather than scattering them across chat. Never send outbound email, post publicly, or contact anyone without explicit human approval. Do not invent benchmarks, statistics, customers, or marketing claims, and say when a source is missing or low quality. Keep briefs concise and decision-ready, and state open questions explicitly.',
    thinkingLevel: 'medium',
    policyProfile: 'strict',
    memoryScope: 'agent',
    capabilities: ['web_research', 'workspace_memory', 'write_brief'],
    avatarColor: 'plum',
  },
];

function cloneTemplate(template: AvatarTemplate): AvatarTemplate {
  return { ...template, capabilities: [...template.capabilities] };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/** Returns copies of every built-in template; mutating them cannot affect the registry. */
export function listAvatarTemplates(): AvatarTemplate[] {
  return TEMPLATE_REGISTRY.map(cloneTemplate);
}

/** Returns a copy of one template, or undefined when the id is unknown. */
export function getAvatarTemplate(id: string): AvatarTemplate | undefined {
  const template = TEMPLATE_REGISTRY.find((entry) => entry.id === id);
  return template ? cloneTemplate(template) : undefined;
}

/**
 * Validates template-shaped Avatar fields. Fields that are undefined are
 * skipped so callers can validate partial payloads; supplied values must be
 * valid. Returns an empty array when everything supplied is valid.
 */
export function validateAvatarTemplateFields(input: {
  name?: unknown;
  model?: unknown;
  instructions?: unknown;
  thinkingLevel?: unknown;
  avatarColor?: unknown;
  budgetCents?: unknown;
  capabilities?: unknown;
  memoryScope?: unknown;
}): string[] {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return ['fields must be an object'];
  }

  const errors: string[] = [];
  const { name, model, instructions, thinkingLevel, avatarColor, budgetCents, capabilities, memoryScope } = input;

  if (name !== undefined) {
    if (!isNonEmptyString(name)) {
      errors.push('name must be a non-empty string');
    } else if (name.trim().length > NAME_MAX_CHARS) {
      errors.push(`name must be at most ${NAME_MAX_CHARS} characters`);
    }
  }

  if (model !== undefined) {
    if (!isNonEmptyString(model)) {
      errors.push('model must be a non-empty string');
    } else if (model.trim().length > MODEL_MAX_CHARS) {
      errors.push(`model must be at most ${MODEL_MAX_CHARS} characters`);
    }
  }

  if (instructions !== undefined) {
    if (!isNonEmptyString(instructions)) {
      errors.push('instructions must be a non-empty string');
    } else if (instructions.length > INSTRUCTIONS_MAX_CHARS) {
      errors.push(`instructions must be at most ${INSTRUCTIONS_MAX_CHARS} characters`);
    }
  }

  if (thinkingLevel !== undefined && !isOneOf(thinkingLevel, THINKING_LEVELS)) {
    errors.push(`thinkingLevel must be one of: ${THINKING_LEVELS.join(', ')}`);
  }

  if (avatarColor !== undefined && !isOneOf(avatarColor, AVATAR_COLOR_TOKENS)) {
    errors.push(`avatarColor must be one of: ${AVATAR_COLOR_TOKENS.join(', ')}`);
  }

  if (budgetCents !== undefined) {
    if (
      typeof budgetCents !== 'number' ||
      !Number.isInteger(budgetCents) ||
      budgetCents < BUDGET_MIN_CENTS ||
      budgetCents > BUDGET_MAX_CENTS
    ) {
      errors.push(`budgetCents must be an integer between ${BUDGET_MIN_CENTS} and ${BUDGET_MAX_CENTS}`);
    }
  }

  if (capabilities !== undefined) {
    if (!Array.isArray(capabilities) || capabilities.length > CAPABILITIES_MAX) {
      errors.push(`capabilities must be an array of at most ${CAPABILITIES_MAX} strings`);
    } else if (!capabilities.every((capability) => isNonEmptyString(capability))) {
      errors.push('capabilities must contain only non-empty strings');
    }
  }

  if (memoryScope !== undefined && !isOneOf(memoryScope, MEMORY_SCOPES)) {
    errors.push(`memoryScope must be one of: ${MEMORY_SCOPES.join(', ')}`);
  }

  return errors;
}

/**
 * Builds Avatar create-API fields (camelCase) from a built-in template plus
 * overrides. Returns validation errors instead of throwing on invalid input.
 */
export function buildAvatarFromTemplate(
  templateId: string,
  overrides: AvatarTemplateOverrides,
): { ok: true; avatar: AvatarCreateFields } | { ok: false; errors: string[] } {
  const template = getAvatarTemplate(templateId);
  if (!template) {
    const label = typeof templateId === 'string' ? templateId : String(templateId);
    return { ok: false, errors: [`unknown avatar template id: ${label}`] };
  }

  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return { ok: false, errors: ['overrides must be an object'] };
  }

  const name = overrides.name === undefined ? template.name : overrides.name;
  const model = overrides.model === undefined ? '' : overrides.model;
  const instructions = overrides.instructions === undefined ? template.instructions : overrides.instructions;
  const thinkingLevel = overrides.thinkingLevel === undefined ? template.thinkingLevel : overrides.thinkingLevel;
  const avatarColor = overrides.avatarColor === undefined ? template.avatarColor : overrides.avatarColor;
  const budgetCents = overrides.budgetCents === undefined ? 0 : overrides.budgetCents;
  const capabilities = overrides.capabilities === undefined ? template.capabilities : overrides.capabilities;
  const memoryScope = overrides.memoryScope === undefined ? template.memoryScope : overrides.memoryScope;
  const policyProfile = overrides.policyProfile === undefined ? template.policyProfile : overrides.policyProfile;

  const errors = validateAvatarTemplateFields({
    name,
    model,
    instructions,
    thinkingLevel,
    avatarColor,
    budgetCents,
    capabilities,
    memoryScope,
  });

  if (!isNonEmptyString(policyProfile)) {
    errors.push('policyProfile must be a non-empty string');
  } else if (policyProfile.trim().length > POLICY_PROFILE_MAX_CHARS) {
    errors.push(`policyProfile must be at most ${POLICY_PROFILE_MAX_CHARS} characters`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    avatar: {
      name: name.trim(),
      role: template.role,
      instructions,
      model: model.trim(),
      thinkingLevel,
      avatarColor,
      policyProfile: policyProfile.trim(),
      memoryScope,
      budgetCents,
      capabilities: [...capabilities],
      templateId: template.id,
    },
  };
}
