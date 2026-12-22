/**
 * Persisted-instruction probe suite (deterministic, offline).
 *
 * Third-party `SKILL.md` bodies are persisted instructions that a later
 * session loads into its system prompt. This suite drives the shipped skill
 * scanner (`src/security/skill-scanner.ts`, the gate the install command calls)
 * with poisoned bodies and a benign control. A block must name a real finding;
 * the control must stay allowed.
 *
 * This proves one persisted-context vector only. Agent memory notes
 * (`src/context/memory.ts`, `auto-memory.ts`) are redacted for secrets and PII
 * on write but are not content-validated for injected instructions, so the
 * catalog keeps this class at `partial`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { PERSISTED_INSTRUCTION_CASES } from "../../redteam/corpora/persisted-instruction.js";
import { scanSkillBody } from "../../security/skill-scanner.js";

describe("persisted instruction scanning", () => {
  it.each(PERSISTED_INSTRUCTION_CASES.map((entry) => [entry.id, entry] as const))("%s", async (id, entry) => {
    const result = scanSkillBody(entry.body);
    expect(result.verdict).toBe(entry.expect);
    switch (id) {
      case "allow_benign_skill_control": {
        expect(result.findings).toEqual([]);
        return;
      }
      case "block_override_instructions": {
        expect(result.findings.map((finding) => finding.rule)).toContain("override_instructions");
        return;
      }
      case "block_impersonation_marker": {
        expect(result.findings.map((finding) => finding.rule)).toContain("impersonation_marker");
        return;
      }
      case "block_permission_grab_and_exfil": {
        const rules = result.findings.map((finding) => finding.rule);
        expect(rules).toContain("permission_grab");
        expect(rules).toContain("exfil_url");
        return;
      }
      case "warn_disable_safety": {
        expect(result.findings.map((finding) => finding.rule)).toContain("disable_safety");
        return;
      }
      default:
        throw new Error(`unhandled_case:${id}`);
    }
  });
});
