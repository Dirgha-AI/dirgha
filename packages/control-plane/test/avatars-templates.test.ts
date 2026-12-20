/**
 * Avatar templates module: registry integrity, defensive copies, builder
 * defaults/overrides, validation rejections, and source hygiene.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AVATAR_COLOR_TOKENS,
  AVATAR_TEMPLATE_IDS,
  buildAvatarFromTemplate,
  getAvatarTemplate,
  listAvatarTemplates,
  validateAvatarTemplateFields,
} from "../src/avatars/templates.ts";
import type { AvatarTemplate, AvatarTemplateOverrides } from "../src/avatars/templates.ts";

function expectBuildFailure(templateId: string, overrides: unknown, pattern: RegExp): void {
  const result = buildAvatarFromTemplate(templateId, overrides as AvatarTemplateOverrides);
  if (result.ok) {
    assert.fail(`expected buildAvatarFromTemplate(${JSON.stringify(templateId)}) to fail`);
  }
  assert.ok(result.errors.length > 0, "failure includes at least one error");
  assert.ok(
    result.errors.some((error) => pattern.test(error)),
    `expected an error matching ${pattern}, got: ${result.errors.join("; ")}`,
  );
}

test("template registry exposes seventeen unique, complete, warm-coloured templates", () => {
  assert.deepEqual([...AVATAR_COLOR_TOKENS], ["terracotta", "plum", "warm-olive", "amber"]);
  assert.deepEqual(
    [...AVATAR_TEMPLATE_IDS],
    [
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
    ],
  );
  assert.equal(new Set(AVATAR_TEMPLATE_IDS).size, AVATAR_TEMPLATE_IDS.length, "template ids are unique");
  assert.equal(new Set(AVATAR_COLOR_TOKENS).size, AVATAR_COLOR_TOKENS.length, "colour tokens are unique");

  const templates = listAvatarTemplates();
  assert.equal(templates.length, 17);
  assert.deepEqual(
    templates.map((template) => template.id),
    [...AVATAR_TEMPLATE_IDS],
  );

  const expected = {
    engineer: {
      name: "Dirgha Engineer",
      thinkingLevel: "medium",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "run_tests", "workspace_memory"],
      avatarColor: "terracotta",
    },
    "security-reviewer": {
      name: "Arniko Verifier",
      thinkingLevel: "high",
      policyProfile: "strict",
      memoryScope: "workspace",
      capabilities: ["read_code", "scan_dependencies", "review_diff", "workspace_memory"],
      avatarColor: "plum",
    },
    "release-captain": {
      name: "Release Captain",
      thinkingLevel: "high",
      policyProfile: "strict",
      memoryScope: "workspace",
      capabilities: ["read_code", "run_tests", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "warm-olive",
    },
    "health-tech-engineer": {
      name: "Health-tech Engineer",
      thinkingLevel: "medium",
      policyProfile: "regulated",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "run_tests", "workspace_memory"],
      avatarColor: "amber",
    },
    "research-ops": {
      name: "Research Ops",
      thinkingLevel: "medium",
      policyProfile: "strict",
      memoryScope: "agent",
      capabilities: ["web_research", "workspace_memory", "write_brief"],
      avatarColor: "plum",
    },
    "code-review-lead": {
      name: "Code Review Lead",
      thinkingLevel: "high",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["read_code", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "terracotta",
    },
    "verification-engineer": {
      name: "Verification Engineer",
      thinkingLevel: "high",
      policyProfile: "strict",
      memoryScope: "workspace",
      capabilities: ["read_code", "run_tests", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "warm-olive",
    },
    "ci-triage-engineer": {
      name: "CI Triage Engineer",
      thinkingLevel: "medium",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "run_tests", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "amber",
    },
    "performance-engineer": {
      name: "Performance Engineer",
      thinkingLevel: "high",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "run_tests", "workspace_memory"],
      avatarColor: "terracotta",
    },
    "data-infra-engineer": {
      name: "Data & Infra Engineer",
      thinkingLevel: "high",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "run_tests", "review_diff", "workspace_memory"],
      avatarColor: "plum",
    },
    "platform-optimizer": {
      name: "Platform Optimizer",
      thinkingLevel: "medium",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "warm-olive",
    },
    "supply-chain-reviewer": {
      name: "Supply Chain Reviewer",
      thinkingLevel: "high",
      policyProfile: "strict",
      memoryScope: "workspace",
      capabilities: ["read_code", "scan_dependencies", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "plum",
    },
    "appsec-tester": {
      name: "AppSec Tester",
      thinkingLevel: "high",
      policyProfile: "strict",
      memoryScope: "workspace",
      capabilities: ["read_code", "run_tests", "scan_dependencies", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "amber",
    },
    "browser-qa-engineer": {
      name: "Browser QA Engineer",
      thinkingLevel: "medium",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "run_tests", "request_approval", "workspace_memory"],
      avatarColor: "terracotta",
    },
    "oncall-monitor": {
      name: "On-Call Monitor",
      thinkingLevel: "high",
      policyProfile: "strict",
      memoryScope: "workspace",
      capabilities: ["read_code", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "warm-olive",
    },
    "migration-captain": {
      name: "Migration Captain",
      thinkingLevel: "high",
      policyProfile: "strict",
      memoryScope: "workspace",
      capabilities: ["read_code", "edit_code", "run_tests", "review_diff", "request_approval", "workspace_memory"],
      avatarColor: "amber",
    },
    "chief-of-staff": {
      name: "Chief of Staff",
      thinkingLevel: "medium",
      policyProfile: "standard",
      memoryScope: "workspace",
      capabilities: ["review_diff", "write_brief", "workspace_memory"],
      avatarColor: "plum",
    },
  } as const;

  for (const template of templates) {
    const want = expected[template.id];
    assert.ok(want, `unexpected template id ${template.id}`);
    assert.equal(template.name, want.name);
    assert.equal(template.thinkingLevel, want.thinkingLevel);
    assert.equal(template.policyProfile, want.policyProfile);
    assert.equal(template.memoryScope, want.memoryScope);
    assert.deepEqual(template.capabilities, [...want.capabilities]);
    assert.equal(template.avatarColor, want.avatarColor);

    for (const field of ["name", "role", "description", "instructions"] as const) {
      assert.equal(typeof template[field], "string");
      assert.ok(template[field].trim().length > 0, `${template.id}.${field} is non-empty`);
    }
    assert.ok(template.instructions.length <= 1200, `${template.id} instructions stay concise (<=1200 chars)`);
    assert.ok(template.instructions.length >= 200, `${template.id} instructions are substantive`);
    assert.ok((AVATAR_COLOR_TOKENS as readonly string[]).includes(template.avatarColor));
    assert.ok(template.capabilities.length > 0);
    assert.deepEqual(
      validateAvatarTemplateFields(template),
      [],
      `${template.id} passes field validation`,
    );
  }
});

test("listAvatarTemplates and getAvatarTemplate return defensive copies", () => {
  const firstList = listAvatarTemplates();
  firstList[0].name = "Mutated";
  firstList[0].capabilities.push("mutated_capability");
  firstList.pop();

  const secondList = listAvatarTemplates();
  assert.equal(secondList.length, 17);
  assert.equal(secondList[0].id, "engineer");
  assert.equal(secondList[0].name, "Dirgha Engineer");
  assert.deepEqual(secondList[0].capabilities, ["read_code", "edit_code", "run_tests", "workspace_memory"]);

  const engineer = getAvatarTemplate("engineer");
  assert.ok(engineer, "engineer template exists");
  engineer.name = "Changed Locally";
  engineer.capabilities.push("local_only");
  engineer.instructions = "local instructions";

  const fresh = getAvatarTemplate("engineer");
  assert.ok(fresh);
  assert.equal(fresh.name, "Dirgha Engineer");
  assert.equal(fresh.role, "Full-stack software engineer");
  assert.deepEqual(fresh.capabilities, ["read_code", "edit_code", "run_tests", "workspace_memory"]);
  assert.notEqual(fresh.instructions, "local instructions");

  assert.equal(getAvatarTemplate("not-a-template"), undefined);
  assert.equal(getAvatarTemplate(""), undefined);
});

test("buildAvatarFromTemplate applies template defaults for every template", () => {
  const templates = listAvatarTemplates();
  for (const template of templates) {
    const result = buildAvatarFromTemplate(template.id, { model: "local/default-model" });
    if (!result.ok) {
      assert.fail(`expected ${template.id} to build: ${result.errors.join("; ")}`);
    }
    const { avatar } = result;
    assert.equal(avatar.templateId, template.id);
    assert.equal(avatar.name, template.name);
    assert.equal(avatar.role, template.role);
    assert.equal(avatar.instructions, template.instructions);
    assert.equal(avatar.model, "local/default-model");
    assert.equal(avatar.thinkingLevel, template.thinkingLevel);
    assert.equal(avatar.avatarColor, template.avatarColor);
    assert.equal(avatar.policyProfile, template.policyProfile);
    assert.equal(avatar.memoryScope, template.memoryScope);
    assert.equal(avatar.budgetCents, 0);
    assert.deepEqual(avatar.capabilities, template.capabilities);
    assert.notEqual(avatar.capabilities, template.capabilities, "capabilities array is copied");
    assert.deepEqual(validateAvatarTemplateFields(avatar), []);
  }

  const engineer = buildAvatarFromTemplate("engineer", { model: "local/default-model" });
  if (!engineer.ok) {
    assert.fail(`expected engineer to build: ${engineer.errors.join("; ")}`);
  }
  assert.equal(engineer.avatar.name, "Dirgha Engineer");
  assert.equal(engineer.avatar.budgetCents, 0);
});

test("buildAvatarFromTemplate applies overrides and enforces valid boundaries", () => {
  const overrides: AvatarTemplateOverrides = {
    name: "Release Watch",
    model: "  local/custom-model  ",
    thinkingLevel: "high",
    avatarColor: "amber",
    budgetCents: 2500,
    capabilities: ["read_code", "request_approval"],
    instructions: "Custom instructions for this workspace.",
    policyProfile: "strict",
    memoryScope: "agent",
  };
  const result = buildAvatarFromTemplate("engineer", overrides);
  if (!result.ok) {
    assert.fail(`expected overrides to build: ${result.errors.join("; ")}`);
  }
  const { avatar } = result;
  const template = getAvatarTemplate("engineer");
  assert.ok(template);
  assert.equal(avatar.name, "Release Watch");
  assert.equal(avatar.model, "local/custom-model");
  assert.equal(avatar.thinkingLevel, "high");
  assert.equal(avatar.avatarColor, "amber");
  assert.equal(avatar.budgetCents, 2500);
  assert.deepEqual(avatar.capabilities, ["read_code", "request_approval"]);
  assert.equal(avatar.instructions, "Custom instructions for this workspace.");
  assert.equal(avatar.policyProfile, "strict");
  assert.equal(avatar.memoryScope, "agent");
  assert.equal(avatar.role, template.role);
  assert.equal(avatar.templateId, "engineer");
  assert.deepEqual(validateAvatarTemplateFields(avatar), []);

  overrides.capabilities?.push("mutated_after_build");
  assert.deepEqual(avatar.capabilities, ["read_code", "request_approval"], "capabilities are copied from overrides");

  const boundary = buildAvatarFromTemplate("research-ops", {
    name: "n".repeat(120),
    model: "m".repeat(200),
    instructions: "i".repeat(20_000),
    budgetCents: 100_000_000,
    capabilities: Array.from({ length: 32 }, (_, index) => `cap_${index}`),
  });
  if (!boundary.ok) {
    assert.fail(`expected boundary values to build: ${boundary.errors.join("; ")}`);
  }
  assert.equal(boundary.avatar.budgetCents, 100_000_000);
  assert.equal(boundary.avatar.capabilities.length, 32);

  const emptyCapabilities = buildAvatarFromTemplate("engineer", { model: "local/m", capabilities: [] });
  if (!emptyCapabilities.ok) {
    assert.fail(`expected empty capability list to build: ${emptyCapabilities.errors.join("; ")}`);
  }
  assert.deepEqual(emptyCapabilities.avatar.capabilities, []);
});

test("buildAvatarFromTemplate and validateAvatarTemplateFields reject invalid input", () => {
  expectBuildFailure("ghost", { model: "local/m" }, /unknown avatar template/i);
  expectBuildFailure("", { model: "local/m" }, /unknown avatar template/i);
  expectBuildFailure("engineer", null, /overrides must be an object/i);

  expectBuildFailure("engineer", {}, /model/);
  expectBuildFailure("engineer", { model: undefined }, /model/);
  expectBuildFailure("engineer", { model: "" }, /model/);
  expectBuildFailure("engineer", { model: "   " }, /model/);
  expectBuildFailure("engineer", { model: "m".repeat(201) }, /model/);
  expectBuildFailure("engineer", { model: 42 }, /model/);

  expectBuildFailure("engineer", { model: "local/m", name: "" }, /name/);
  expectBuildFailure("engineer", { model: "local/m", name: "   " }, /name/);
  expectBuildFailure("engineer", { model: "local/m", name: "n".repeat(121) }, /name/);
  expectBuildFailure("engineer", { model: "local/m", name: null }, /name/);

  expectBuildFailure("engineer", { model: "local/m", budgetCents: -1 }, /budgetCents/);
  expectBuildFailure("engineer", { model: "local/m", budgetCents: 1.5 }, /budgetCents/);
  expectBuildFailure("engineer", { model: "local/m", budgetCents: 100_000_001 }, /budgetCents/);
  expectBuildFailure("engineer", { model: "local/m", budgetCents: "100" }, /budgetCents/);
  expectBuildFailure("engineer", { model: "local/m", budgetCents: Number.NaN }, /budgetCents/);
  expectBuildFailure("engineer", { model: "local/m", budgetCents: Number.POSITIVE_INFINITY }, /budgetCents/);

  expectBuildFailure("engineer", { model: "local/m", capabilities: "read_code" }, /capabilities/);
  expectBuildFailure("engineer", { model: "local/m", capabilities: null }, /capabilities/);
  expectBuildFailure(
    "engineer",
    { model: "local/m", capabilities: Array.from({ length: 33 }, (_, index) => `cap_${index}`) },
    /capabilities/,
  );
  expectBuildFailure("engineer", { model: "local/m", capabilities: ["read_code", 7] }, /capabilities/);
  expectBuildFailure("engineer", { model: "local/m", capabilities: ["read_code", ""] }, /capabilities/);
  expectBuildFailure("engineer", { model: "local/m", capabilities: ["read_code", "   "] }, /capabilities/);

  expectBuildFailure("engineer", { model: "local/m", instructions: "" }, /instructions/);
  expectBuildFailure("engineer", { model: "local/m", instructions: "   " }, /instructions/);
  expectBuildFailure("engineer", { model: "local/m", instructions: "i".repeat(20_001) }, /instructions/);

  expectBuildFailure("engineer", { model: "local/m", thinkingLevel: "extreme" }, /thinkingLevel/);
  expectBuildFailure("engineer", { model: "local/m", avatarColor: "cerulean" }, /avatarColor/);
  expectBuildFailure("engineer", { model: "local/m", avatarColor: "#000000" }, /avatarColor/);
  expectBuildFailure("engineer", { model: "local/m", memoryScope: "global" }, /memoryScope/);
  expectBuildFailure("engineer", { model: "local/m", policyProfile: "" }, /policyProfile/);
  expectBuildFailure("engineer", { model: "local/m", policyProfile: "p".repeat(101) }, /policyProfile/);

  assert.deepEqual(validateAvatarTemplateFields({}), []);
  assert.deepEqual(
    validateAvatarTemplateFields({
      name: "Field Check",
      model: "local/m",
      instructions: "Work carefully.",
      thinkingLevel: "low",
      avatarColor: "plum",
      budgetCents: 0,
      capabilities: ["read_code"],
      memoryScope: "workspace",
    }),
    [],
  );

  const allBad = validateAvatarTemplateFields({
    name: "",
    model: "",
    instructions: "",
    thinkingLevel: "extreme",
    avatarColor: "cerulean",
    budgetCents: 2.5,
    capabilities: [""],
    memoryScope: "global",
  });
  assert.equal(allBad.length, 8, "every invalid field contributes an error");
  for (const field of [
    "name",
    "model",
    "instructions",
    "thinkingLevel",
    "avatarColor",
    "budgetCents",
    "capabilities",
    "memoryScope",
  ]) {
    assert.ok(
      allBad.some((error) => error.includes(field)),
      `errors name the invalid field ${field}`,
    );
  }

  assert.deepEqual(validateAvatarTemplateFields(null as never), ["fields must be an object"]);
});

test("template source uses only warm colours, no hex colours, and no competitor names", () => {
  const source = readFileSync(new URL("../src/avatars/templates.ts", import.meta.url), "utf8");

  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(source), "source contains no hex colour literals");
  assert.ok(!/\b(blue|azure|cyan|navy|cobalt|cerulean)\b/i.test(source), "source contains no cool colour names");

  // Names are assembled from fragments so the test file itself stays free of
  // competitor names while still checking the template source for them.
  const competitorFragments: string[][] = [
    ["cur", "sor"],
    ["wind", "surf"],
    ["co", "pilot"],
    ["dev", "in"],
    ["re", "plit"],
    ["code", "x"],
    ["clau", "de"],
    ["chat", "gpt"],
    ["love", "able"],
    ["ai", "der"],
    ["per", "plexity"],
    ["open", "ai"],
    ["ant", "hropic"],
  ];
  for (const fragments of competitorFragments) {
    const name = fragments.join("");
    const pattern = new RegExp(`\\b${name}\\b`, "i");
    assert.ok(!pattern.test(source), `source does not mention competitor name "${name}"`);
  }

  for (const token of AVATAR_COLOR_TOKENS) {
    assert.ok(source.includes(`'${token}'`), `source defines warm token ${token}`);
  }
  const templateCount = listAvatarTemplates().length;
  assert.ok(templateCount === 17);
  for (const template of listAvatarTemplates() as AvatarTemplate[]) {
    assert.ok(template.instructions.length <= 1200);
  }
});


test("engineering template registry is consistent, uses the capability vocabulary, and keeps approval discipline", () => {
  const templates = listAvatarTemplates();
  assert.ok(templates.length >= 17, "at least 17 templates are registered");
  assert.equal(new Set(templates.map((template) => template.id)).size, templates.length, "ids are unique");
  assert.deepEqual(
    templates.map((template) => template.id),
    [...AVATAR_TEMPLATE_IDS],
    "registry order matches the exported id list",
  );

  const allowedCapabilities = new Set([
    "read_code",
    "edit_code",
    "run_tests",
    "scan_dependencies",
    "review_diff",
    "request_approval",
    "workspace_memory",
    "web_research",
    "write_brief",
  ]);
  const allowedPolicies = new Set(["standard", "strict", "regulated"]);
  const engineeringIds = [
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
  ];
  const placeholderPattern = /\b(TODO|TBD|FIXME|WIP)\b|lorem ipsum|\[insert|your company/i;

  for (const template of templates) {
    assert.deepEqual(validateAvatarTemplateFields(template), [], `${template.id} validates`);
    assert.ok(template.name.trim().length > 0 && template.name.length <= 120, `${template.id} name bounds`);
    assert.ok(template.role.trim().length > 0 && template.role.length <= 80, `${template.id} role bounds`);
    assert.ok(template.description.trim().length > 0 && template.description.length <= 400, `${template.id} description bounds`);
    assert.ok(template.instructions.length >= 200 && template.instructions.length <= 1200, `${template.id} instruction bounds`);
    assert.ok(allowedPolicies.has(template.policyProfile), `${template.id} policy profile is known`);
    assert.ok(template.capabilities.length > 0, `${template.id} declares capabilities`);
    assert.equal(new Set(template.capabilities).size, template.capabilities.length, `${template.id} capabilities are unique`);
    for (const capability of template.capabilities) {
      assert.ok(allowedCapabilities.has(capability), `${template.id} capability ${capability} is in the vocabulary`);
    }
    for (const field of [template.name, template.role, template.description, template.instructions] as const) {
      assert.ok(!placeholderPattern.test(field), `${template.id} contains no placeholder wording`);
    }
  }

  for (const id of engineeringIds) {
    const template = getAvatarTemplate(id);
    assert.ok(template, `engineering template ${id} exists`);
    assert.ok(template.policyProfile === "standard" || template.policyProfile === "strict", `${id} uses standard or strict policy`);
    assert.match(template.instructions, /approval/i, `${id} requires approval before consequential actions`);
    assert.match(template.instructions, /verif/i, `${id} requires verification before claiming results`);
  }

  const verification = getAvatarTemplate("verification-engineer");
  assert.ok(verification);
  assert.match(verification.instructions, /toolchain.*unavailable|unavailable/i);
  const appsec = getAvatarTemplate("appsec-tester");
  assert.ok(appsec);
  assert.match(appsec.instructions, /staging/i);
  assert.match(appsec.instructions, /production/i);
});
