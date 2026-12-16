import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateAssayResult } from "../../lab-contracts/src/index.js";
import {
  runThermostabilityAssay,
  ThermostabilityAssayInputError,
  type ThermostabilityInput,
  type ThermostabilitySampleInput,
} from "../src/index.js";

const PROTOCOL_HASH = "a".repeat(64);
const RAW_HASH = "b".repeat(64);

function sample(overrides: Partial<ThermostabilitySampleInput> = {}): ThermostabilitySampleInput {
  return {
    sample_id: "sample-1",
    tm_c: 95,
    replicates: [94.9, 95, 95.1],
    ...overrides,
  };
}

function input(overrides: Partial<ThermostabilityInput> = {}): ThermostabilityInput {
  return {
    campaign_id: "campaign-1",
    protocol_sha256: PROTOCOL_HASH,
    samples: [sample()],
    controls: [
      { control_id: "control-1", expected: "pass", observed: "pass", passed: true },
    ],
    provenance: "simulated",
    ...overrides,
  };
}

function malformed(value: unknown): ThermostabilityInput {
  return value as ThermostabilityInput;
}

describe("runThermostabilityAssay", () => {
  it("builds a valid passing assay", () => {
    const result = runThermostabilityAssay(input());

    expect(result.schema).toBe("dirgha.lab.assay-result/1");
    expect(result.kind).toBe("thermostability");
    expect(result.campaign_id).toBe("campaign-1");
    expect(result.protocol_sha256).toBe(PROTOCOL_HASH);
    expect(result.samples).toEqual([{
      sample_id: "sample-1",
      value: 95,
      unit: "°C",
      replicates: [94.9, 95, 95.1],
      raw_artifact: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      qc: "pass",
    }]);
    expect(result.qc.passed).toBe(true);
    expect(result.qc.checks.every((entry) => entry.passed)).toBe(true);
    expect(validateAssayResult(result)).toEqual([]);
  });

  it("preserves a supplied raw artifact hash", () => {
    const result = runThermostabilityAssay(input({
      samples: [sample({ raw_sha256: RAW_HASH })],
    }));

    expect(result.samples[0]?.raw_artifact.sha256).toBe(RAW_HASH);
    expect(result.qc.checks.find((entry) => entry.name === "raw_artifact_hashes")?.details)
      .toContain("1 supplied hashes");
  });

  it("fails QC for duplicate sample IDs", () => {
    const result = runThermostabilityAssay(input({
      samples: [sample(), sample({ tm_c: 96, replicates: [95.9, 96, 96.1] })],
    }));

    expect(result.qc.passed).toBe(false);
    expect(result.samples.every((entry) => entry.qc === "fail")).toBe(true);
    expect(result.qc.checks.find((entry) => entry.name === "sample_ids_unique_non_empty")?.passed)
      .toBe(false);
    expect(validateAssayResult(result)).toEqual([]);
  });

  it("fails closed on an empty sample ID", () => {
    expect(() => runThermostabilityAssay(input({ samples: [sample({ sample_id: " " })] })))
      .toThrow(ThermostabilityAssayInputError);
  });

  it("defaults omitted replicates to tm_c and returns failed QC", () => {
    const result = runThermostabilityAssay(input({
      samples: [{ sample_id: "sample-1", tm_c: 95 }],
    }));

    expect(result.samples[0]?.replicates).toEqual([95]);
    expect(result.samples[0]?.qc).toBe("fail");
    expect(result.qc.passed).toBe(false);
    expect(result.qc.checks.find((entry) => entry.name === "minimum_two_replicates")?.passed)
      .toBe(false);
    expect(validateAssayResult(result)).toEqual([]);
  });

  it("rejects an explicitly empty replicate array as malformed", () => {
    expect(() => runThermostabilityAssay(input({ samples: [sample({ replicates: [] })] })))
      .toThrow(/replicates must be a non-empty array/);
  });

  it("fails sample and overall QC when CV exceeds the default limit", () => {
    const result = runThermostabilityAssay(input({
      samples: [sample({ replicates: [90, 100, 110] })],
    }));

    expect(result.samples[0]?.qc).toBe("fail");
    expect(result.qc.passed).toBe(false);
    expect(result.qc.checks.find((entry) => entry.name === "cv_within_limit")?.passed).toBe(false);
  });

  it("honors a custom max_cv", () => {
    const assay = input({ samples: [sample({ replicates: [90, 100, 110] })] });
    expect(runThermostabilityAssay(assay).qc.passed).toBe(false);
    expect(runThermostabilityAssay(assay, { max_cv: 0.1 }).qc.passed).toBe(true);
  });

  it("treats the CV limit as inclusive", () => {
    const result = runThermostabilityAssay(input({
      samples: [sample({ tm_c: 100, replicates: [95, 105] })],
    }));

    expect(result.qc.passed).toBe(true);
  });

  it("handles zero-mean replicate sets deterministically", () => {
    const zero = runThermostabilityAssay(input({
      samples: [sample({ tm_c: 0, replicates: [0, 0, 0] })],
    }));
    const mixed = runThermostabilityAssay(input({
      samples: [sample({ tm_c: 0, replicates: [-1, 1] })],
    }));

    expect(zero.qc.passed).toBe(true);
    expect(mixed.qc.passed).toBe(false);
  });

  it("fails overall QC for a failed control without failing sample QC", () => {
    const result = runThermostabilityAssay(input({
      controls: [
        { control_id: "control-1", expected: "pass", observed: "fail", passed: false },
      ],
    }));

    expect(result.samples[0]?.qc).toBe("pass");
    expect(result.qc.passed).toBe(false);
    expect(result.qc.checks.find((entry) => entry.name === "controls_passed")?.details)
      .toContain("control-1");
  });

  it("fails closed on an invalid protocol hash", () => {
    expect(() => runThermostabilityAssay(input({ protocol_sha256: "not-a-hash" })))
      .toThrow(/protocol_sha256/);
    expect(() => runThermostabilityAssay(input({ protocol_sha256: "A".repeat(64) })))
      .toThrow(/protocol_sha256/);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "fails closed on non-finite tm_c %s",
    (tm_c) => {
      expect(() => runThermostabilityAssay(input({ samples: [sample({ tm_c })] })))
        .toThrow(/tm_c must be finite/);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "fails closed on non-finite replicate %s",
    (replicate) => {
      expect(() => runThermostabilityAssay(input({
        samples: [sample({ replicates: [95, replicate] })],
      }))).toThrow(/replicates must contain only finite numbers/);
    },
  );

  it("generates deterministic raw hashes from canonical sample data", () => {
    const first = runThermostabilityAssay(input());
    const second = runThermostabilityAssay(input({
      samples: [{
        replicates: [94.9, 95, 95.1],
        tm_c: 95,
        sample_id: "sample-1",
      }],
    }));
    const expected = createHash("sha256").update(JSON.stringify({
      replicates: [94.9, 95, 95.1],
      sample_id: "sample-1",
      tm_c: 95,
    }), "utf8").digest("hex");

    expect(first.samples[0]?.raw_artifact.sha256).toBe(expected);
    expect(second.samples[0]?.raw_artifact.sha256).toBe(expected);
  });

  it("changes the generated raw hash when canonical sample data changes", () => {
    const first = runThermostabilityAssay(input());
    const second = runThermostabilityAssay(input({
      samples: [sample({ replicates: [94.8, 95, 95.1] })],
    }));

    expect(second.samples[0]?.raw_artifact.sha256).not.toBe(first.samples[0]?.raw_artifact.sha256);
  });

  it("preserves real provenance", () => {
    const result = runThermostabilityAssay(input({ provenance: "real" }));
    expect(result.provenance).toBe("real");
  });

  it("preserves metadata", () => {
    const metadata = { instrument: "offline-fixture", nested: { batch: 7 } };
    const result = runThermostabilityAssay(input({ metadata }));
    expect(result.metadata).toEqual(metadata);
  });

  it("fails closed on malformed top-level input", () => {
    for (const value of [null, [], {}, "assay"]) {
      expect(() => runThermostabilityAssay(malformed(value))).toThrow(ThermostabilityAssayInputError);
    }
  });

  it("fails closed on malformed sample containers", () => {
    expect(() => runThermostabilityAssay(malformed({ ...input(), samples: {} })))
      .toThrow(/samples must be a non-empty array/);
    expect(() => runThermostabilityAssay(malformed({ ...input(), samples: [null] })))
      .toThrow(/samples\[0\] must be an object/);
  });

  it("fails closed on malformed controls", () => {
    expect(() => runThermostabilityAssay(malformed({ ...input(), controls: {} })))
      .toThrow(/controls must be an array/);
    expect(() => runThermostabilityAssay(malformed({
      ...input(),
      controls: [{ control_id: "control-1", expected: "pass", observed: "pass", passed: "yes" }],
    }))).toThrow(/controls\[0\].passed must be boolean/);
  });

  it("fails closed on an invalid supplied raw hash", () => {
    expect(() => runThermostabilityAssay(input({
      samples: [sample({ raw_sha256: "B".repeat(64) })],
    }))).toThrow(/raw_sha256/);
  });

  it("fails closed on invalid provenance and metadata", () => {
    expect(() => runThermostabilityAssay(malformed({ ...input(), provenance: "unknown" })))
      .toThrow(/provenance/);
    expect(() => runThermostabilityAssay(malformed({ ...input(), metadata: [] })))
      .toThrow(/metadata must be an object/);
  });

  it("fails closed on invalid options", () => {
    expect(() => runThermostabilityAssay(input(), { max_cv: -1 })).toThrow(/max_cv/);
    expect(() => runThermostabilityAssay(input(), { max_cv: Number.NaN })).toThrow(/max_cv/);
    expect(() => runThermostabilityAssay(input(), { assay_id: "" })).toThrow(/assay_id/);
    expect(() => runThermostabilityAssay(input(), malformed(null) as never)).toThrow(/options must be an object/);
  });

  it("derives a deterministic assay ID by default", () => {
    const first = runThermostabilityAssay(input());
    const second = runThermostabilityAssay(input());
    expect(first.assay_id).toBe(second.assay_id);
    expect(first.assay_id).toMatch(/^thermostability-[a-f0-9]{64}$/);
  });

  it("accepts an explicit assay ID", () => {
    const result = runThermostabilityAssay(input(), { assay_id: "assay-custom" });
    expect(result.assay_id).toBe("assay-custom");
  });

  it("does not mutate input arrays or objects", () => {
    const source = input();
    const snapshot = structuredClone(source);
    runThermostabilityAssay(source);
    expect(source).toEqual(snapshot);
  });
});
