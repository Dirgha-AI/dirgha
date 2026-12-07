import i18n from "i18next";
import { afterEach, beforeEach, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SkillInfo } from "../../generated/app-server";
import {
  SKILL_SCAN_FINDINGS_CAP,
  skillOriginLabel,
  skillScanAt,
  skillScanError,
  skillScanFindingText,
  skillScanFindings,
  skillScanLabel,
  skillScanState,
  skillScanTruncated,
  skillStatusLabel,
  type SkillScanFields,
  type SkillScanFinding,
} from "./skillPresentation";

const STATUSES = Object.keys({ active: 1, shadowed: 1, disabled: 1, invalid: 1 } satisfies Record<
  SkillInfo["status"],
  1
>) as SkillInfo["status"][];

function skill(overrides: Partial<SkillInfo> & SkillScanFields): SkillInfo {
  return { originKind: "local", originLabel: "project:agents", scope: "project", sourceRoot: "agents", ...overrides } as SkillInfo;
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("zh-CN");
});
afterEach(() => {
  __setLocaleForTests("en");
});

it("says where a Skill comes from instead of its raw source", () => {
  const t = i18n.t.bind(i18n);
  expect(skillOriginLabel(skill({}), t)).toBe("当前项目 · .agents");
  expect(skillOriginLabel(skill({ scope: "user", sourceRoot: "claude" }), t)).toBe("用户设置 · .claude");
  expect(skillOriginLabel(skill({ originKind: "bundled", originLabel: "Dirgha bundled" }), t)).toBe(
    "Dirgha 内置",
  );
  // A provider is named by its own id.
  expect(skillOriginLabel(skill({ originKind: "provider", originLabel: "executor:acme" }), t)).toBe(
    "executor:acme",
  );
});

it("says every Skill status in Chinese", () => {
  const t = i18n.t.bind(i18n);
  const labels = STATUSES.map((status) => skillStatusLabel(status, t));
  expect(labels.filter((label) => /[A-Za-z]/.test(label))).toEqual([]);
});

const FINDING: SkillScanFinding = {
  ruleId: "no-shell-true",
  severity: "high",
  file: "SKILL.md",
  line: 12,
  message: "Runs a shell command",
};

it("renders no scan verdict for a Skill whose DTO has no scan fields", () => {
  const t = i18n.t.bind(i18n);
  const local = skill({});
  expect(skillScanState(local)).toBeNull();
  expect(skillScanLabel(local, t)).toBeNull();
  expect(skillScanFindings(local)).toEqual([]);
  expect(skillScanAt(local)).toBeNull();
  expect(skillScanError(local)).toBeNull();
  expect(skillScanTruncated(local)).toBe(false);
});

it("says every scan verdict in Chinese, findings counted from the DTO list", () => {
  const t = i18n.t.bind(i18n);
  expect(skillScanLabel(skill({ scanVerdict: null }), t)).toBe("未扫描");
  expect(skillScanLabel(skill({ scanVerdict: "clean", scanFindings: [] }), t)).toBe("干净");
  expect(skillScanLabel(skill({ scanVerdict: "error", scanFindings: [] }), t)).toBe("错误");
  expect(
    skillScanLabel(
      skill({ scanVerdict: "findings", scanFindings: [FINDING, FINDING] }),
      t,
    ),
  ).toBe("2 项发现");
});

it("reads scan metadata and normalises findings from untyped DTO fields", () => {
  const scanned = skill({
    scanVerdict: "findings",
    scanAt: "2026-12-07T09:00:00.000Z",
    scanError: "scanner exited 2",
    scanTruncated: true,
    scanFindings: [
      FINDING,
      { ruleId: "half-typed", line: "12" },
      "not a finding",
      { severity: "low" },
    ] as unknown as SkillScanFinding[],
  });
  expect(skillScanAt(scanned)).toBe("2026-12-07T09:00:00.000Z");
  expect(skillScanError(scanned)).toBe("scanner exited 2");
  expect(skillScanTruncated(scanned)).toBe(true);
  const findings = skillScanFindings(scanned);
  expect(findings).toHaveLength(2);
  expect(findings[1]).toEqual({
    ruleId: "half-typed",
    severity: "",
    file: "",
    line: 0,
    message: "",
  });
  expect(skillScanFindingText(FINDING)).toBe(
    "high · no-shell-true · SKILL.md:12 — Runs a shell command",
  );
  expect(SKILL_SCAN_FINDINGS_CAP).toBe(20);
  expect(skillScanFindings(skill({ scanFindings: null }))).toEqual([]);
});
