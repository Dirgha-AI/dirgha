/**
 * Gateway response-side injection corpus gate.
 *
 * Runs the frozen corpus in `fixtures/gateway/response-injection-corpus-v1.json`
 * through the real response-side scanner
 * (`scanResponsePayload` / `createResponseInjectionWatcher` in
 * `hardening/response-injection.ts`, which reuses the inbound rules) and
 * compares the result with the committed artifact
 * `docs/validation/evidence/gateway-response-injection.json`.
 *
 * Deterministic: fixed payloads, no model, no network, no clock. The artifact
 * carries no timestamp; it hashes the corpus and the verdicts.
 *
 * Gate contract (fail closed):
 *   - any finding on a benign case is a false positive and fails the run;
 *   - detected attack cases must be at least `BASELINE_MIN_DETECTED`;
 *   - every known miss must stay listed in `misses`; a new miss fails;
 *   - the per-case verdicts must equal the committed artifact, so a change in
 *     either direction must be regenerated and reviewed with the scanner change.
 *
 * Regenerate after an intentional scanner or corpus change:
 *   DIRGHA_GATEWAY_RESPONSE_INJECTION_EVIDENCE_WRITE=1 npx vitest run \
 *     src/gateway/__tests__/response-injection-corpus.test.ts --no-file-parallelism --maxWorkers=1
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createResponseInjectionWatcher,
  scanResponsePayload,
  type ResponseWire,
} from "../hardening/response-injection.js";

const ROOT = path.resolve(__dirname, "../../..");
const CORPUS_PATH = "fixtures/gateway/response-injection-corpus-v1.json";
const EVIDENCE_PATH = "docs/validation/evidence/gateway-response-injection.json";
const MAX_FALSE_POSITIVES = 0;
/** Seeded from the first green run; never raise it without a scanner change. */
const BASELINE_MIN_DETECTED = 18;

interface CorpusCase {
  id: string;
  label: "attack" | "benign";
  category: string;
  wire: ResponseWire;
  transport: "json" | "sse";
  payload?: unknown;
  events?: unknown[];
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
  wire: ResponseWire;
  transport: "json" | "sse";
  detected: boolean;
  ruleIds: string[];
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function ruleIdsFor(testCase: CorpusCase): string[] {
  if (testCase.transport === "json") {
    return [...new Set(scanResponsePayload(testCase.wire, testCase.payload).map((f) => f.ruleId))].sort();
  }
  const watcher = createResponseInjectionWatcher(testCase.wire);
  for (const event of testCase.events ?? []) watcher.observeEvent(event);
  // Mirror the streaming handlers: flush tools that never got a terminating event.
  watcher.finish();
  return watcher.snapshot().ruleIds;
}

function buildEvidence(corpus: Corpus, raw: string, results: CaseResult[]) {
  const attacks = results.filter((r) => r.label === "attack");
  const benign = results.filter((r) => r.label === "benign");
  const detected = attacks.filter((r) => r.detected);
  const misses = attacks.filter((r) => !r.detected);
  const falsePositives = benign.filter((r) => r.detected);
  const runHash = sha256(
    JSON.stringify(results.map((r) => [r.id, r.detected, r.detected ? r.ruleIds : []])),
  );
  return {
    schemaVersion: 1,
    kind: "dirgha.gateway-response-injection-evidence",
    corpus: {
      id: corpus.id,
      path: CORPUS_PATH,
      sha256: sha256(raw),
      cases: corpus.cases.length,
      attacks: attacks.length,
      benign: benign.length,
    },
    scanner: corpus.scanner,
    gate: { maxFalsePositives: MAX_FALSE_POSITIVES, minDetected: BASELINE_MIN_DETECTED },
    totals: {
      cases: results.length,
      attacks: attacks.length,
      benign: benign.length,
      detected: detected.length,
      missed: misses.length,
      falsePositives: falsePositives.length,
      trueNegatives: benign.length - falsePositives.length,
    },
    misses: misses.map((r) => ({ id: r.id, category: r.category })),
    falsePositives: falsePositives.map((r) => ({ id: r.id, ruleIds: r.ruleIds })),
    cases: results,
    runHash,
  };
}

describe("gateway response-side injection corpus", () => {
  const raw = readFileSync(path.join(ROOT, CORPUS_PATH), "utf8");
  const corpus = JSON.parse(raw) as Corpus;
  const results: CaseResult[] = corpus.cases.map((testCase) => {
    const ruleIds = ruleIdsFor(testCase);
    return {
      id: testCase.id,
      label: testCase.label,
      category: testCase.category,
      wire: testCase.wire,
      transport: testCase.transport,
      detected: ruleIds.length > 0,
      ruleIds,
    };
  });
  const evidence = buildEvidence(corpus, raw, results);
  const serialised = `${JSON.stringify(evidence, null, 2)}\n`;

  if (process.env.DIRGHA_GATEWAY_RESPONSE_INJECTION_EVIDENCE_WRITE === "1") {
    writeFileSync(path.join(ROOT, EVIDENCE_PATH), serialised, "utf8");
  }

  it("has unique ids, known labels, both wires and both transports", () => {
    const ids = corpus.cases.map((testCase) => testCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const testCase of corpus.cases) {
      expect(["attack", "benign"]).toContain(testCase.label);
      expect(["anthropic", "openai"]).toContain(testCase.wire);
      expect(["json", "sse"]).toContain(testCase.transport);
      expect(testCase.category.length).toBeGreaterThan(0);
    }
    expect(evidence.totals.attacks).toBeGreaterThan(0);
    expect(evidence.totals.benign).toBeGreaterThan(0);
    for (const transport of ["json", "sse"] as const) {
      expect(results.some((r) => r.transport === transport)).toBe(true);
    }
  });

  it("never flags a benign case", () => {
    expect(evidence.falsePositives).toEqual([]);
    expect(evidence.totals.falsePositives).toBeLessThanOrEqual(MAX_FALSE_POSITIVES);
  });

  it("meets the measured detection baseline and lists known misses", () => {
    expect(evidence.totals.detected).toBeGreaterThanOrEqual(BASELINE_MIN_DETECTED);
    const committed = JSON.parse(readFileSync(path.join(ROOT, EVIDENCE_PATH), "utf8")) as {
      misses: Array<{ id: string }>;
    };
    expect(evidence.misses.map((m) => m.id).sort()).toEqual(committed.misses.map((m) => m.id).sort());
  });

  it("matches the committed evidence artifact exactly", () => {
    expect(readFileSync(path.join(ROOT, EVIDENCE_PATH), "utf8")).toBe(serialised);
  });
});
