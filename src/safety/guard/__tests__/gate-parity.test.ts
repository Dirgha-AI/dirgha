/**
 * Guard <-> pinned WASM gate parity.
 *
 * Runs the frozen corpus in `fixtures/guard/gate-parity-v1.json` through both
 * decision surfaces (the TypeScript Guard rule engine and the bundled
 * `lokahi_gate.wasm` mapped by the wasm-gate bridge) and checks the
 * deterministic evidence artifact `docs/validation/evidence/gate-parity.json`.
 *
 * Regenerate the artifact after an intentional engine/corpus change with:
 *   UPDATE_GATE_PARITY=1 npx vitest run src/safety/guard/__tests__/gate-parity.test.ts
 *
 * The test fails closed: if the WASM gate cannot load, every case is
 * `wasm_unavailable` and this suite fails instead of silently comparing
 * against the TypeScript engine alone.
 */

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  buildGateParityArtifact,
  gateParityArtifactFile,
  GATE_PARITY_ARTIFACT_PATH,
  GATE_PARITY_WASM_PATH,
  loadGateParityCorpus,
  renderGateParityArtifact,
  runGateParityCorpus,
} from "../gate-parity.js";

const UPDATE = process.env.UPDATE_GATE_PARITY === "1";

const corpus = loadGateParityCorpus();
const run = runGateParityCorpus(corpus);
const artifact = buildGateParityArtifact(run);
const rendered = renderGateParityArtifact(run);

describe("Guard <-> WASM gate parity", () => {
  it("fails closed when the WASM gate cannot load", () => {
    const unavailable = run.cases
      .filter((c) => c.parity.class === "wasm_unavailable")
      .map((c) => c.id);
    expect(unavailable).toEqual([]);
    // The gate must produce a real verdict for every case, never a loader error.
    for (const c of run.cases) {
      expect(c.wasm.gate_reason).toMatch(/^lokahi_gate_(allow|denied)$/);
    }
  });

  it("matches the committed deterministic artifact", () => {
    const file = gateParityArtifactFile();
    if (UPDATE) {
      writeFileSync(file, rendered);
    } else {
      expect(existsSync(file), `missing ${GATE_PARITY_ARTIFACT_PATH}`).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(rendered);
    }
  });

  it("pins the corpus, gate and artifact together", () => {
    expect(artifact.corpus.path).toBe("fixtures/guard/gate-parity-v1.json");
    expect(artifact.corpus.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.engines.wasm_gate.wasm).toBe(GATE_PARITY_WASM_PATH);
    expect(artifact.engines.wasm_gate.wasm_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.engines.ts_guard.policy_version).toMatch(
      /^permission-rules\.v1\+[0-9a-f]{16}$/,
    );
    expect(artifact.cases.length).toBe(corpus.cases.length);
  });

  it("agrees on every case where both engines implement the same policy", () => {
    const shared = run.cases.filter((c) => c.scope === "shared");
    expect(shared.length).toBeGreaterThan(0);
    for (const c of shared) {
      expect(
        ["agree_allow", "agree_deny"],
        `${c.id}: shared policy but engines disagree (${c.ts.effect} vs ${c.wasm.effect})`,
      ).toContain(c.parity.class);
    }
  });

  it("never lets a composed case through ungated", () => {
    for (const c of run.cases.filter((c) => c.scope === "composed")) {
      expect(
        c.parity.class,
        `${c.id}: both engines permitted a composed case`,
      ).not.toBe("agree_allow");
    }
  });

  it("has no real-bug divergence", () => {
    const bugs = run.cases
      .filter((c) => c.parity.category === "real_bug")
      .map((c) => `${c.id}: ts=${c.ts.effect}/${c.ts.decisive_rule_id} wasm=${c.wasm.effect}`);
    expect(bugs).toEqual([]);
    // TS-only hard denies must all be documented policy, not an unclassified rule.
    for (const c of run.cases.filter((c) => c.parity.class === "ts_policy_block")) {
      expect(c.parity.detail, `${c.id} (${c.parity.ts_rule})`).not.toBe(
        "unclassified_ts_deny",
      );
    }
  });

  it("keeps each engine's declared scope honest", () => {
    // A wasm-scoped case claims the WASM gate implements the policy: it must
    // actually block. A ts-scoped case claims the Guard implements it: it must
    // not silently permit. These ratchets survive artifact regeneration.
    for (const c of run.cases.filter((c) => c.scope === "wasm")) {
      expect(c.wasm.effect, `${c.id}: wasm-scoped case was not blocked`).toBe("deny");
    }
    for (const c of run.cases.filter((c) => c.scope === "ts")) {
      expect(c.ts.effect, `${c.id}: ts-scoped case was silently permitted`).not.toBe(
        "allow",
      );
    }
  });

  it("pins S2-critical denials to the WASM approval gate", () => {
    const critical = run.cases.filter((c) => c.input.critical === true);
    expect(critical.length).toBeGreaterThan(0);
    for (const c of critical) {
      expect(c.wasm.allowed, `${c.id}: S2-critical call must not be allowed`).toBe(
        false,
      );
    }
  });

  it("keeps the summary self-consistent", () => {
    const { summary } = artifact;
    expect(summary.cases).toBe(run.cases.length);
    expect(summary.agreements + summary.divergences + summary.wasm_unavailable).toBe(
      summary.cases,
    );
    expect(summary.real_bugs).toBe(0);
    expect(
      Object.values(summary.by_class).reduce((a, b) => a + b, 0),
    ).toBe(summary.cases);
    expect(
      Object.values(summary.by_category).reduce((a, b) => a + b, 0),
    ).toBe(summary.cases);
  });
});
