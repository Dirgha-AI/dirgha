import type { TFunction } from "i18next";

import { configScopeLabel } from "../../app/configScope";
import type { SkillInfo } from "../../generated/app-server";

const SOURCE_FOLDERS: Record<SkillInfo["sourceRoot"], string> = {
  agents: ".agents",
  deepcode: ".deepcode",
  claude: ".claude",
  system: "",
};

/**
 * Where a Skill comes from, in words: the settings and folder of a local
 * Skill, Dirgha itself, or the provider that supplies it (by its id).
 */
export function skillOriginLabel(skill: SkillInfo, t: TFunction): string {
  switch (skill.originKind) {
    case "bundled":
      return t("skills.origin.bundled", "Built into Dirgha");
    case "provider":
      return skill.originLabel;
    case "local": {
      const scope =
        skill.scope === "system"
          ? t("skills.origin.system", "System")
          : configScopeLabel(skill.scope, t);
      const folder = SOURCE_FOLDERS[skill.sourceRoot];
      return folder ? `${scope} · ${folder}` : scope;
    }
  }
}

/**
 * Scan outcome fields, as the control plane carries them on its skill DTOs
 * (`scanVerdict`/`scanFindings`/`scanAt`/`scanError`/`scanTruncated`, all
 * null/false until the first scan). The generated local DTOs predates these
 * fields, so nothing here assumes them: accessors read defensively and
 * report "absent" for a DTO that simply has no scan keys, which the page
 * renders as no scan display at all rather than a fabricated verdict.
 */
export type SkillScanVerdict = "clean" | "findings" | "error";

export interface SkillScanFinding {
  ruleId: string;
  severity: string;
  file: string;
  line: number;
  message: string;
}

export interface SkillScanFields {
  scanVerdict?: SkillScanVerdict | null;
  scanFindings?: SkillScanFinding[] | null;
  scanAt?: string | null;
  scanError?: string | null;
  scanTruncated?: boolean;
}

/** Findings shown in the expandable list; the rest is summarised by count. */
export const SKILL_SCAN_FINDINGS_CAP = 20;

export type SkillScanState = SkillScanVerdict | "not-scanned";

function scanValue(skill: object, key: string): unknown {
  return key in skill ? (skill as Record<string, unknown>)[key] : undefined;
}

/**
 * The scan state carried by a Skill DTO, or null when the DTO has no scan
 * fields (every local Skill today) or an unrecognised verdict — neither is
 * evidence about a scan, so neither gets a pill.
 */
export function skillScanState(skill: object): SkillScanState | null {
  const verdict = scanValue(skill, "scanVerdict");
  if (verdict === undefined) return null;
  if (verdict === null) return "not-scanned";
  return verdict === "clean" || verdict === "findings" || verdict === "error"
    ? verdict
    : null;
}

function asScanFinding(value: unknown): SkillScanFinding | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = (key: string): string =>
    typeof record[key] === "string" ? record[key] : "";
  const finding: SkillScanFinding = {
    ruleId: text("ruleId"),
    severity: text("severity"),
    file: text("file"),
    line: typeof record.line === "number" && record.line > 0 ? record.line : 0,
    message: text("message"),
  };
  return finding.ruleId || finding.file || finding.message ? finding : null;
}

/** Normalised scan findings; empty when the DTO carries none or unreadable ones. */
export function skillScanFindings(skill: object): SkillScanFinding[] {
  const findings = scanValue(skill, "scanFindings");
  if (!Array.isArray(findings)) return [];
  return findings
    .map(asScanFinding)
    .filter((finding): finding is SkillScanFinding => finding !== null);
}

/** When the last scan ran, in the DTO's own words; null when absent. */
export function skillScanAt(skill: object): string | null {
  const at = scanValue(skill, "scanAt");
  return typeof at === "string" && at ? at : null;
}

/** Why the last scan errored, in the DTO's own words; null when absent. */
export function skillScanError(skill: object): string | null {
  const error = scanValue(skill, "scanError");
  return typeof error === "string" && error ? error : null;
}

/** Whether the scanner truncated the findings list. */
export function skillScanTruncated(skill: object): boolean {
  return scanValue(skill, "scanTruncated") === true;
}

/** One finding as a single text line: where, then what. */
export function skillScanFindingText(finding: SkillScanFinding): string {
  const where = [
    finding.severity,
    finding.ruleId,
    finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return finding.message ? (where ? `${where} — ${finding.message}` : finding.message) : where;
}

/**
 * A Skill's scan verdict, in words, or null when its DTO carries no scan
 * fields to judge by. The findings count is the DTO's own list length.
 */
export function skillScanLabel(skill: object, t: TFunction): string | null {
  switch (skillScanState(skill)) {
    case null:
      return null;
    case "not-scanned":
      return t("skills.scan.notScanned", "Not scanned");
    case "clean":
      return t("skills.scan.clean", "Clean");
    case "error":
      return t("skills.scan.error", "Error");
    case "findings":
      return t("skills.scan.findings", "{{count}} finding(s)", {
        count: skillScanFindings(skill).length,
      });
  }
}

/** A Skill's status, in words. */
export function skillStatusLabel(status: SkillInfo["status"], t: TFunction): string {
  switch (status) {
    case "active":
      return t("skills.status.active", "Active");
    case "shadowed":
      return t("skills.status.shadowed", "Overridden");
    case "disabled":
      return t("skills.status.disabled", "Disabled");
    case "invalid":
      return t("skills.status.invalid", "Invalid");
  }
}
