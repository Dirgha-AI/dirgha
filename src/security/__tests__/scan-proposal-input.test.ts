/**
 * `collectScanFindings` input normalization for scan → Guard rule proposals.
 *
 * Covers every accepted input shape (Arniko report, findings envelope, bare
 * array, AppSec receipt, already-normalized finding, mixed arrays), the
 * defaulting rules, and the named-error contract for malformed items so a
 * partially-understood input can never look clean.
 *
 * Note on ordering in `adaptOne`: a record that has string `scanner`,
 * string `ruleId`, a valid `severity`, and a string `message` plus a string
 * `file` or `target` matches the normalized-finding shape and is returned
 * verbatim (no defaulting, no extra-field stripping). These tests pin that
 * observed behavior as well as the scanner-adaptation path taken otherwise.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { APPSEC_RECEIPT_SCHEMA } from "../../appsec/report.js";
import { NORMALIZED_FINDING_SCHEMA } from "../findings-to-rule.js";
import { collectScanFindings } from "../scan-proposal-input.js";

const APPSEC_RECEIPT = {
  schema: APPSEC_RECEIPT_SCHEMA,
  receiptId: "rcpt-1",
  findingId: "appsec-ssrf-metadata",
  probe: "ssrf_metadata",
  target: "https://api.example.test/v1",
  verdict: "finding",
  evidenceSha256: "a".repeat(64),
  testSha256: "b".repeat(64),
  policy: { tool: "appsec", reason: "authorized target" },
  issuedAt: "2026-12-19T12:00:00.000Z",
};

const NORMALIZED_FINDING = {
  schema: NORMALIZED_FINDING_SCHEMA,
  scanner: "semgrep",
  ruleId: "typescript.lang.security.audit.eval",
  message: "eval of user input",
  severity: "error",
  file: "src/run.ts",
  line: 12,
  state: "reachable",
};

const BUILTIN_SECRET_FINDING = {
  scanner: "dirgha-builtin-secrets",
  ruleId: "builtin-aws-access-key",
  message: "AWS Access Key ID detected (AKIAIO…MPL)",
  severity: "error",
  file: "src/config.ts",
  line: 3,
  redactedMatch: "AKIAIO…MPL",
};

const ARNIKO_FINDING = {
  scanner: "semgrep",
  ruleId: "javascript.express.security.audit.ssrf",
  message: "request URL flows into fetch",
  severity: "warning",
  file: "src/proxy.ts",
  line: 42,
};

const UNRECOGNIZED_ITEM =
  "unrecognized item: expected an AppSec receipt, a scanner finding or a normalized finding";
const UNRECOGNIZED_JSON =
  "unrecognized JSON: expected a scan report (results[].findings), a findings array, AppSec receipts or a normalized finding";

describe("collectScanFindings", () => {
  describe("Arniko local-scan report (results[].findings)", () => {
    it("flattens findings across multiple results in order, preserving indices", () => {
      const report = {
        targetDir: "fixture",
        results: [
          {
            scanner: "dirgha-builtin-secrets",
            status: "executed",
            findings: [
              BUILTIN_SECRET_FINDING,
              {
                ...BUILTIN_SECRET_FINDING,
                ruleId: "builtin-slack-token",
                message: "Slack token detected (xoxb-…)",
                severity: "warning",
                file: "src/notify.ts",
                line: 10,
                redactedMatch: "xoxb-…",
              },
            ],
          },
          {
            scanner: "semgrep",
            status: "executed",
            findings: [ARNIKO_FINDING],
          },
        ],
      };

      const result = collectScanFindings(report);
      expect(result.errors).toEqual([]);
      // These findings have message + file + a valid severity, so they match
      // the normalized-finding shape and are returned verbatim, in order.
      expect(result.findings).toEqual([
        {
          scanner: "dirgha-builtin-secrets",
          ruleId: "builtin-aws-access-key",
          message: "AWS Access Key ID detected (AKIAIO…MPL)",
          severity: "error",
          file: "src/config.ts",
          line: 3,
          redactedMatch: "AKIAIO…MPL",
        },
        {
          scanner: "dirgha-builtin-secrets",
          ruleId: "builtin-slack-token",
          message: "Slack token detected (xoxb-…)",
          severity: "warning",
          file: "src/notify.ts",
          line: 10,
          redactedMatch: "xoxb-…",
        },
        {
          scanner: "semgrep",
          ruleId: "javascript.express.security.audit.ssrf",
          message: "request URL flows into fetch",
          severity: "warning",
          file: "src/proxy.ts",
          line: 42,
        },
      ]);
    });

    it("reports non-object results as named errors and keeps the global index running", () => {
      const result = collectScanFindings({
        results: [
          null,
          { findings: [BUILTIN_SECRET_FINDING, BUILTIN_SECRET_FINDING] },
          "not-a-result",
          { findings: [ARNIKO_FINDING] },
        ],
      });
      expect(result.findings.map((f) => f.ruleId)).toEqual([
        "builtin-aws-access-key",
        "builtin-aws-access-key",
        "javascript.express.security.audit.ssrf",
      ]);
      expect(result.errors).toEqual([
        { index: 0, reason: "scan result must be an object" },
        { index: 3, reason: "scan result must be an object" },
      ]);
    });

    it("records the index of a malformed finding within the flattened report", () => {
      const result = collectScanFindings({
        results: [
          { findings: [{ scanner: "semgrep" }] },
          {
            findings: [
              {
                scanner: "semgrep",
                ruleId: "ok",
                severity: "note",
                message: "m",
                file: "a.ts",
              },
              {
                scanner: "semgrep",
                ruleId: "bad-severity",
                severity: "loud",
                message: "m",
                file: "b.ts",
              },
            ],
          },
        ],
      });
      expect(result.findings).toEqual([
        {
          scanner: "semgrep",
          ruleId: "ok",
          severity: "note",
          message: "m",
          file: "a.ts",
        },
      ]);
      expect(result.errors).toEqual([
        { index: 0, reason: "finding.ruleId must be a non-empty string" },
        {
          index: 2,
          reason: "finding.severity must be one of note|warning|error|critical",
        },
      ]);
    });

    it("treats missing or non-array result.findings as an empty result list", () => {
      expect(collectScanFindings({ results: [{ scanner: "semgrep" }] })).toEqual({
        findings: [],
        errors: [],
      });
      expect(
        collectScanFindings({ results: [{ findings: "not-an-array" }] }),
      ).toEqual({ findings: [], errors: [] });
      expect(collectScanFindings({ results: [] })).toEqual({
        findings: [],
        errors: [],
      });
    });

    it("adapts report findings without message/file through the scanner path", () => {
      const result = collectScanFindings({
        results: [
          {
            findings: [
              {
                scanner: "semgrep",
                ruleId: "rule-x",
                severity: "error",
                line: 7,
              },
            ],
          },
        ],
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "semgrep",
          ruleId: "rule-x",
          message: "semgrep/rule-x finding",
          severity: "error",
          line: 7,
          state: "present",
        },
      ]);
    });
  });

  describe("envelopes", () => {
    it("accepts a { findings: [...] } envelope", () => {
      const result = collectScanFindings({
        findings: [BUILTIN_SECRET_FINDING, ARNIKO_FINDING],
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toHaveLength(2);
      expect(result.findings[0]).toBe(BUILTIN_SECRET_FINDING);
      expect(result.findings[1]).toBe(ARNIKO_FINDING);
    });

    it("accepts a bare array of scanner findings", () => {
      const result = collectScanFindings([ARNIKO_FINDING]);
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([ARNIKO_FINDING]);
      expect(result.findings[0]).toBe(ARNIKO_FINDING);
    });

    it("returns empty findings and errors for an empty array", () => {
      expect(collectScanFindings([])).toEqual({ findings: [], errors: [] });
    });

    it("returns empty findings and errors for an empty findings envelope", () => {
      expect(collectScanFindings({ findings: [] })).toEqual({
        findings: [],
        errors: [],
      });
    });

    it("does not silently drop unreadable envelope items", () => {
      const result = collectScanFindings({
        findings: [
          null,
          "string-item",
          42,
          [],
          {},
          { scanner: "semgrep", ruleId: 5, severity: "error" },
          ARNIKO_FINDING,
        ],
      });
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toBe(ARNIKO_FINDING);
      expect(result.errors).toEqual([
        { index: 0, reason: UNRECOGNIZED_ITEM },
        { index: 1, reason: UNRECOGNIZED_ITEM },
        { index: 2, reason: UNRECOGNIZED_ITEM },
        { index: 3, reason: UNRECOGNIZED_ITEM },
        { index: 4, reason: UNRECOGNIZED_ITEM },
        { index: 5, reason: "finding.ruleId must be a non-empty string" },
      ]);
    });

    it("rejects empty and unrecognized objects with a named error", () => {
      const empty = collectScanFindings({});
      expect(empty).toEqual({
        findings: [],
        errors: [{ index: 0, reason: UNRECOGNIZED_JSON }],
      });

      // A non-array `findings` is not a findings envelope and not a report.
      const badFindings = collectScanFindings({ findings: "nope" });
      expect(badFindings.findings).toEqual([]);
      expect(badFindings.errors).toEqual(empty.errors);
    });

    it("reports non-object, non-array input as a named error at index 0", () => {
      for (const value of [null, undefined, "text", 7, true]) {
        expect(collectScanFindings(value)).toEqual({
          findings: [],
          errors: [{ index: 0, reason: "input must be a JSON object or array" }],
        });
      }
    });
  });

  describe("AppSec receipts", () => {
    it("accepts a single receipt at top level by schema", () => {
      const result = collectScanFindings(APPSEC_RECEIPT);
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "appsec",
          ruleId: "ssrf_metadata",
          message:
            "AppSec probe ssrf_metadata reproduced a finding against https://api.example.test/v1",
          severity: "error",
          target: "https://api.example.test/v1",
          state: "present",
          fingerprint: "appsec-ssrf-metadata",
        },
      ]);
    });

    it("accepts a receipt without a schema when the receipt shape is complete", () => {
      const { schema: _schema, ...shapeOnly } = APPSEC_RECEIPT;
      const result = collectScanFindings(shapeOnly);
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "appsec",
          ruleId: "ssrf_metadata",
          message:
            "AppSec probe ssrf_metadata reproduced a finding against https://api.example.test/v1",
          severity: "error",
          target: "https://api.example.test/v1",
          state: "present",
          fingerprint: "appsec-ssrf-metadata",
        },
      ]);
    });

    it("recognizes the schema-tagged receipt even when shape fields are absent", () => {
      const result = collectScanFindings({
        schema: APPSEC_RECEIPT_SCHEMA,
        probe: "ssrf_metadata",
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "appsec",
          ruleId: "ssrf_metadata",
          message:
            "AppSec probe ssrf_metadata reproduced a finding against undefined",
          severity: "error",
          state: "present",
          fingerprint: undefined,
        },
      ]);
    });

    it("does not treat an incomplete receipt shape as a receipt", () => {
      const incomplete = {
        probe: "ssrf_metadata",
        target: "https://api.example.test/v1",
        verdict: "clean",
        findingId: "appsec-ssrf-metadata",
      };
      const result = collectScanFindings(incomplete);
      expect(result.findings).toEqual([]);
      expect(result.errors).toEqual([
        { index: 0, reason: UNRECOGNIZED_JSON },
      ]);
    });
  });

  describe("normalized dirgha.scan.finding.v1 records", () => {
    it("returns a top-level schema-tagged normalized record verbatim", () => {
      const result = collectScanFindings(NORMALIZED_FINDING);
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([NORMALIZED_FINDING]);
      expect(result.findings[0]).toBe(NORMALIZED_FINDING);
    });

    it("returns a normalized-shaped record with message and file verbatim", () => {
      const record = {
        scanner: "semgrep",
        ruleId: "r",
        message: "m",
        severity: "critical",
        file: "src/a.ts",
        state: "exploitable",
      };
      const result = collectScanFindings(record);
      expect(result.errors).toEqual([]);
      expect(result.findings[0]).toBe(record);
    });

    it("returns a normalized-shaped record with message and target verbatim", () => {
      const record = {
        scanner: "semgrep",
        ruleId: "r",
        message: "m",
        severity: "warning",
        target: "https://api.example.test",
      };
      const result = collectScanFindings(record);
      expect(result.errors).toEqual([]);
      expect(result.findings[0]).toBe(record);
    });

    it("adapts a normalized-shaped record that omits message through the scanner path", () => {
      const result = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "error",
        file: "src/a.ts",
        line: 9,
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "semgrep",
          ruleId: "r",
          message: "semgrep/r finding",
          severity: "error",
          file: "src/a.ts",
          line: 9,
          state: "present",
        },
      ]);
    });

    it("adapts a normalized-shaped record with message but no file or target through the scanner path", () => {
      const result = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "note",
        message: "has message, no scope",
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "semgrep",
          ruleId: "r",
          message: "has message, no scope",
          severity: "note",
          state: "present",
        },
      ]);
    });

    it("rejects a record whose severity is not a known severity", () => {
      const result = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "loud",
        message: "m",
        file: "a.ts",
      });
      expect(result.findings).toEqual([]);
      expect(result.errors).toEqual([
        {
          index: 0,
          reason: "finding.severity must be one of note|warning|error|critical",
        },
      ]);
    });
  });

  describe("scanner finding adaptation", () => {
    it("defaults a missing, non-string or blank message to scanner/ruleId finding", () => {
      for (const message of [undefined, "", "   ", 123]) {
        const result = collectScanFindings({
          scanner: "semgrep",
          ruleId: "rule-x",
          severity: "error",
          message,
        });
        expect(result.errors).toEqual([]);
        expect(result.findings[0]).toEqual({
          scanner: "semgrep",
          ruleId: "rule-x",
          message: "semgrep/rule-x finding",
          severity: "error",
          state: "present",
        });
      }

      const kept = collectScanFindings({
        scanner: "semgrep",
        ruleId: "rule-x",
        severity: "error",
        message: "  real message  ",
      });
      expect(kept.errors).toEqual([]);
      expect(kept.findings[0].message).toBe("  real message  ");
    });

    it("accepts all four severities and preserves file/line when supplied", () => {
      for (const severity of ["note", "warning", "error", "critical"] as const) {
        const result = collectScanFindings({
          scanner: "trivy",
          ruleId: "CVE-0000",
          severity,
          file: "package-lock.json",
          line: 4,
        });
        expect(result.errors).toEqual([]);
        expect(result.findings[0]).toEqual({
          scanner: "trivy",
          ruleId: "CVE-0000",
          message: "trivy/CVE-0000 finding",
          severity,
          file: "package-lock.json",
          line: 4,
          state: "present",
        });
      }
    });

    it("omits file and line when they are not provided or the wrong type", () => {
      const result = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "error",
        file: 12,
        line: "12",
      });
      expect(result.errors).toEqual([]);
      expect(result.findings[0]).toEqual({
        scanner: "semgrep",
        ruleId: "r",
        message: "semgrep/r finding",
        severity: "error",
        state: "present",
      });
    });

    it("keeps an explicit valid scanner state and falls back to present for an unknown one", () => {
      for (const state of [
        "exploitable",
        "reachable",
        "present",
        "unreachable",
        "not_applicable",
        "unknown",
      ]) {
        const result = collectScanFindings({
          scanner: "semgrep",
          ruleId: "r",
          severity: "error",
          state,
        });
        expect(result.errors).toEqual([]);
        expect(result.findings[0].state).toBe(state);
      }

      const fallback = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "error",
        state: "made-up",
      });
      expect(fallback.errors).toEqual([]);
      expect(fallback.findings[0].state).toBe("present");
    });

    it("keeps explicit target and fingerprint strings and ignores non-string values", () => {
      const kept = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "error",
        target: "https://api.example.test",
        fingerprint: "fp-1",
      });
      expect(kept.errors).toEqual([]);
      expect(kept.findings[0]).toEqual({
        scanner: "semgrep",
        ruleId: "r",
        message: "semgrep/r finding",
        severity: "error",
        target: "https://api.example.test",
        fingerprint: "fp-1",
        state: "present",
      });

      const ignored = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "error",
        target: 42,
        fingerprint: null,
      });
      expect(ignored.errors).toEqual([]);
      expect(ignored.findings[0]).not.toHaveProperty("target");
      expect(ignored.findings[0]).not.toHaveProperty("fingerprint");
    });

    it("adapts a built-in secret finding with error severity", () => {
      const result = collectScanFindings({
        scanner: "dirgha-builtin-secrets",
        ruleId: "builtin-aws-access-key",
        severity: "error",
        file: "src/config.ts",
        line: 3,
        redactedMatch: "AKIA…",
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "dirgha-builtin-secrets",
          ruleId: "builtin-aws-access-key",
          message: "dirgha-builtin-secrets/builtin-aws-access-key finding",
          severity: "error",
          file: "src/config.ts",
          line: 3,
          state: "present",
        },
      ]);
    });

    it("adapts a built-in secret finding, defaulting non-error severity to warning and missing fields", () => {
      const result = collectScanFindings({
        scanner: "dirgha-builtin-secrets",
        ruleId: "builtin-slack-token",
        severity: "critical",
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "dirgha-builtin-secrets",
          ruleId: "builtin-slack-token",
          message: "dirgha-builtin-secrets/builtin-slack-token finding",
          severity: "warning",
          line: 0,
          state: "present",
        },
      ]);
    });

    it("does not use the built-in secret path when scanner is not dirgha-builtin-secrets", () => {
      const result = collectScanFindings({
        scanner: "gitleaks",
        ruleId: "aws-access-token",
        severity: "warning",
        file: "src/config.ts",
        line: 3,
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "gitleaks",
          ruleId: "aws-access-token",
          message: "gitleaks/aws-access-token finding",
          severity: "warning",
          file: "src/config.ts",
          line: 3,
          state: "present",
        },
      ]);
    });
  });

  describe("mixed inputs, ordering and duplicates", () => {
    it("collects receipts, scanner findings and normalized records together in order", () => {
      const result = collectScanFindings([
        APPSEC_RECEIPT,
        ARNIKO_FINDING,
        NORMALIZED_FINDING,
        BUILTIN_SECRET_FINDING,
      ]);
      expect(result.errors).toEqual([]);
      expect(result.findings.map((f) => f.scanner)).toEqual([
        "appsec",
        "semgrep",
        "semgrep",
        "dirgha-builtin-secrets",
      ]);
      expect(result.findings[0].fingerprint).toBe("appsec-ssrf-metadata");
      expect(result.findings[1]).toBe(ARNIKO_FINDING);
      expect(result.findings[2]).toBe(NORMALIZED_FINDING);
      expect(result.findings[3]).toBe(BUILTIN_SECRET_FINDING);
    });

    it("keeps duplicate findings instead of deduplicating them", () => {
      const result = collectScanFindings([
        ARNIKO_FINDING,
        ARNIKO_FINDING,
        { ...ARNIKO_FINDING },
      ]);
      expect(result.errors).toEqual([]);
      expect(result.findings).toHaveLength(3);
      expect(result.findings[0]).toEqual(result.findings[1]);
      expect(result.findings[2]).toEqual(result.findings[1]);
      expect(result.findings[2]).not.toBe(result.findings[1]);
    });

    it("keeps valid findings alongside errors and reports exact item indices", () => {
      const result = collectScanFindings([
        ARNIKO_FINDING,
        null,
        APPSEC_RECEIPT,
        { scanner: "semgrep", ruleId: 7, severity: "error" },
        NORMALIZED_FINDING,
      ]);
      expect(result.findings.map((f) => f.scanner)).toEqual([
        "semgrep",
        "appsec",
        "semgrep",
      ]);
      expect(result.errors).toEqual([
        { index: 1, reason: UNRECOGNIZED_ITEM },
        { index: 3, reason: "finding.ruleId must be a non-empty string" },
      ]);
    });

    it("rejects a scanner finding with a missing or non-string ruleId", () => {
      for (const ruleId of [undefined, null, 5]) {
        const result = collectScanFindings({
          scanner: "semgrep",
          ruleId,
          severity: "error",
        });
        expect(result.findings).toEqual([]);
        expect(result.errors).toEqual([
          { index: 0, reason: "finding.ruleId must be a non-empty string" },
        ]);
      }
    });

    it("pins the current behavior for string-but-empty ruleIds", () => {
      // With a valid string severity, `isNormalizedFinding` matches first, so
      // an empty string ruleId reaches the scanner adapter without the
      // "must be a non-empty string" gate.
      for (const ruleId of ["", "   "]) {
        const result = collectScanFindings({
          scanner: "semgrep",
          ruleId,
          severity: "error",
        });
        expect(result.errors).toEqual([]);
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0].ruleId).toBe(ruleId);
        expect(result.findings[0].message).toBe(`semgrep/${ruleId} finding`);
      }

      // With an invalid severity the record is not normalized-shaped, so the
      // scanner branch runs its non-empty ruleId check first.
      const blankWithBadSeverity = collectScanFindings({
        scanner: "semgrep",
        ruleId: "   ",
        severity: "loud",
      });
      expect(blankWithBadSeverity.findings).toEqual([]);
      expect(blankWithBadSeverity.errors).toEqual([
        { index: 0, reason: "finding.ruleId must be a non-empty string" },
      ]);
    });

    it("accepts a single top-level scanner finding", () => {
      const result = collectScanFindings({
        scanner: "semgrep",
        ruleId: "r",
        severity: "error",
        message: "m",
        file: "a.ts",
      });
      expect(result.errors).toEqual([]);
      expect(result.findings).toEqual([
        {
          scanner: "semgrep",
          ruleId: "r",
          severity: "error",
          message: "m",
          file: "a.ts",
        },
      ]);
    });

    it("is deterministic for repeated calls on the same input", () => {
      const input = {
        results: [
          {
            findings: [
              BUILTIN_SECRET_FINDING,
              null,
              APPSEC_RECEIPT,
              NORMALIZED_FINDING,
              { scanner: "semgrep", ruleId: 5, severity: "bogus" },
            ],
          },
        ],
      };
      expect(collectScanFindings(input)).toEqual(collectScanFindings(input));
    });
  });
});
