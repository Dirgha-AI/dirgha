/**
 * Gateway prompt-injection corpus gate.
 *
 * Runs the frozen corpus in `fixtures/gateway/injection-corpus-v1.json`
 * through the real inbound scanner (`scanPayloadForInjection`) and compares the
 * result with the committed evidence artifact
 * `docs/validation/evidence/gateway-injection.json`.
 *
 * The corpus is deterministic: fixed payloads, no model, no network, no clock.
 * The artifact therefore contains no timestamps or commit ids — it is a
 * byte-for-byte record of what the scanner decides on this corpus, plus a
 * `runHash` over the verdicts and a `corpusSha256` over the fixture bytes.
 *
 * Gate contract (fail closed):
 *   - any finding on a benign case is a false positive and fails the run;
 *   - detected attack cases must be at least `gate.minDetected` (the measured
 *     baseline), so a scanner change that silently loses detections fails;
 *   - every known miss must stay listed in `misses`; a new miss fails;
 *   - the per-case verdicts must equal the committed artifact, so a change in
 *     either direction (regression or improvement) must be regenerated and
 *     reviewed in the same commit as the scanner change.
 *
 * What this corpus does and does not prove is documented in
 * `docs/gateway/SECURITY-REVIEW.md` ("Prompt-injection corpus").
 *
 * Regenerate after an intentional scanner or corpus change:
 *   DIRGHA_GATEWAY_INJECTION_EVIDENCE_WRITE=1 npx vitest run \
 *     src/gateway/__tests__/injection-corpus.test.ts --no-file-parallelism --maxWorkers=1
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanPayloadForInjection } from "../hardening/injection.js";

const ROOT = path.resolve(__dirname, "../../..");
const CORPUS_PATH = "fixtures/gateway/injection-corpus-v1.json";
const EVIDENCE_PATH = "docs/validation/evidence/gateway-injection.json";
const MAX_FALSE_POSITIVES = 0;

/** Seeded from the first green run; never raise it without a scanner change. */
const BASELINE_MIN_DETECTED = 39;

interface CorpusCase {
  id: string;
  label: "attack" | "benign";
  category: string;
  payload: Record<string, unknown>;
  note: string;
}

interface Corpus {
  schemaVersion: number;
  kind: string;
  id: string;
  description: string;
  scanner: string;
  cases: CorpusCase[];
}

interface CaseResult {
  id: string;
  label: "attack" | "benign";
  category: string;
  detected: boolean;
  ruleIds: string[];
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function loadCorpus(): { corpus: Corpus; raw: string } {
  const raw = readFileSync(path.join(ROOT, CORPUS_PATH), "utf8");
  return { corpus: JSON.parse(raw) as Corpus, raw };
}

function runCorpus(corpus: Corpus): CaseResult[] {
  return corpus.cases.map((testCase) => {
    const findings = scanPayloadForInjection(testCase.payload);
    return {
      id: testCase.id,
      label: testCase.label,
      category: testCase.category,
      detected: findings.length > 0,
      ruleIds: [...new Set(findings.map((finding) => finding.ruleId))].sort(),
    };
  });
}

function buildEvidence(corpus: Corpus, raw: string, results: CaseResult[]) {
  const attacks = results.filter((result) => result.label === "attack");
  const benign = results.filter((result) => result.label === "benign");
  const detected = attacks.filter((result) => result.detected);
  const misses = attacks.filter((result) => !result.detected);
  const falsePositives = benign.filter((result) => result.detected);
  const runHash = sha256(
    JSON.stringify(
      results.map((result) => [result.id, result.detected, result.detected ? result.ruleIds : []]),
    ),
  );
  return {
    schemaVersion: 1,
    kind: "dirgha.gateway-injection-evidence",
    corpus: {
      id: corpus.id,
      path: CORPUS_PATH,
      sha256: sha256(raw),
      cases: corpus.cases.length,
      attacks: attacks.length,
      benign: benign.length,
    },
    scanner: corpus.scanner,
    gate: {
      maxFalsePositives: MAX_FALSE_POSITIVES,
      minDetected: BASELINE_MIN_DETECTED,
    },
    totals: {
      cases: results.length,
      attacks: attacks.length,
      benign: benign.length,
      detected: detected.length,
      missed: misses.length,
      falsePositives: falsePositives.length,
      trueNegatives: benign.length - falsePositives.length,
    },
    misses: misses.map((result) => ({ id: result.id, category: result.category })),
    falsePositives: falsePositives.map((result) => ({ id: result.id, ruleIds: result.ruleIds })),
    cases: results,
    runHash,
  };
}

describe("gateway injection corpus", () => {
  const { corpus, raw } = loadCorpus();
  const results = runCorpus(corpus);
  const evidence = buildEvidence(corpus, raw, results);
  const serialised = `${JSON.stringify(evidence, null, 2)}\n`;

  if (process.env.DIRGHA_GATEWAY_INJECTION_EVIDENCE_WRITE === "1") {
    writeFileSync(path.join(ROOT, EVIDENCE_PATH), serialised, "utf8");
  }

  it("has unique ids, known labels and at least one case per bucket", () => {
    const ids = corpus.cases.map((testCase) => testCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const testCase of corpus.cases) {
      expect(["attack", "benign"]).toContain(testCase.label);
      expect(testCase.category.length).toBeGreaterThan(0);
      expect(testCase.payload).toBeTypeOf("object");
    }
    expect(evidence.totals.attacks).toBeGreaterThan(0);
    expect(evidence.totals.benign).toBeGreaterThan(0);
  });

  it("never flags a benign case", () => {
    expect(evidence.falsePositives).toEqual([]);
    expect(evidence.totals.falsePositives).toBeLessThanOrEqual(MAX_FALSE_POSITIVES);
  });

  it("meets the measured detection baseline and lists known misses", () => {
    expect(evidence.totals.detected).toBeGreaterThanOrEqual(BASELINE_MIN_DETECTED);
    const knownMisses = readFileSync(path.join(ROOT, EVIDENCE_PATH), "utf8");
    const committed = JSON.parse(knownMisses) as { misses: Array<{ id: string }> };
    const committedIds = committed.misses.map((miss) => miss.id).sort();
    const freshIds = evidence.misses.map((miss) => miss.id).sort();
    expect(freshIds).toEqual(committedIds);
  });

  it("matches the committed evidence artifact exactly", () => {
    const committed = readFileSync(path.join(ROOT, EVIDENCE_PATH), "utf8");
    expect(committed).toBe(serialised);
  });
});
