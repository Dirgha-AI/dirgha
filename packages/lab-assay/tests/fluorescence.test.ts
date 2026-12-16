import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateAssayResult } from "../../lab-contracts/src/index.js";
import {
  buildFluorescenceTemplate,
  FluorescenceAssayInputError,
  runFluorescenceAssay,
  type FluorescenceInput,
  type FluorescenceSampleInput,
} from "../src/index.js";

const PROTOCOL_HASH = "a".repeat(64);
const RAW_HASH = "b".repeat(64);

function sample(overrides: Partial<FluorescenceSampleInput> = {}): FluorescenceSampleInput {
  return {
    sample_id: "sample-1",
    intensity_au: 1000,
    replicates: [999, 1000, 1001],
    ...overrides,
  };
}

function input(overrides: Partial<FluorescenceInput> = {}): FluorescenceInput {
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

function malformed(value: unknown): FluorescenceInput {
  return value as FluorescenceInput;
}

describe("runFluorescenceAssay", () => {
  it("builds a valid passing assay", () => {
    const result = runFluorescenceAssay(input());

    expect(result.schema).toBe("dirgha.lab.assay-result/1");
    expect(result.kind).toBe("fluorescence");
    expect(result.campaign_id).toBe("campaign-1");
    expect(result.protocol_sha256).toBe(PROTOCOL_HASH);
    expect(result.samples).toEqual([{
      sample_id: "sample-1",
      value: 1000,
      unit: "RFU",
      replicates: [999, 1000, 1001],
      raw_artifact: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      qc: "pass",
    }]);
    expect(result.qc.passed).toBe(true);
    expect(result.qc.checks.every((entry) => entry.passed)).toBe(true);
    expect(validateAssayResult(result)).toEqual([]);
  });

  it("runs a protocol produced by the fluorescence template", () => {
    const { metadata } = buildFluorescenceTemplate({
      replicates: 3,
      sampleIds: ["sample-1"],
    });
    const result = runFluorescenceAssay(input({ protocol_sha256: metadata.protocol_sha256 }));

    expect(result.protocol_sha256).toBe(metadata.protocol_sha256);
    expect(validateAssayResult(result)).toEqual([]);
    expect(result.qc.passed).toBe(true);
  });

  it("preserves a supplied raw artifact hash", () => {
    const result = runFluorescenceAssay(input({
      samples: [sample({ raw_sha256: RAW_HASH })],
    }));

    expect(result.samples[0]?.raw_artifact.sha256).toBe(RAW_HASH);
    expect(result.qc.checks.find((entry) => entry.name === "raw_artifact_hashes")?.details)
      .toContain("1 supplied hashes");
  });

  it("fails QC for duplicate sample IDs", () => {
    const result = runFluorescenceAssay(input({
      samples: [sample(), sample({ intensity_au: 2000, replicates: [1999, 2000, 2001] })],
    }));

    expect(result.qc.passed).toBe(false);
    expect(result.samples.every((entry) => entry.qc === "fail")).toBe(true);
    expect(result.qc.checks.find((entry) => entry.name === "sample_ids_unique_non_empty")?.passed)
      .toBe(false);
    expect(validateAssayResult(result)).toEqual([]);
  });

  it("defaults omitted replicates to the intensity and returns failed QC", () => {
    const result = runFluorescenceAssay(input({
      samples: [{ sample_id: "sample-1", intensity_au: 1000 }],
    }));

    expect(result.samples[0]?.replicates).toEqual([1000]);
    expect(result.samples[0]?.qc).toBe("fail");
    expect(result.qc.passed).toBe(false);
    expect(result.qc.checks.find((entry) => entry.name === "minimum_two_replicates")?.passed)
      .toBe(false);
    expect(validateAssayResult(result)).toEqual([]);
  });

  it("fails sample and overall QC when CV exceeds the default limit", () => {
    const result = runFluorescenceAssay(input({
      samples: [sample({ replicates: [900, 1000, 1100] })],
    }));

    expect(result.samples[0]?.qc).toBe("fail");
    expect(result.qc.passed).toBe(false);
    expect(result.qc.checks.find((entry) => entry.name === "cv_within_limit")?.passed).toBe(false);
  });

  it("honors a custom max_cv and treats the limit as inclusive", () => {
    const assay = input({ samples: [sample({ replicates: [900, 1000, 1100] })] });
    expect(runFluorescenceAssay(assay).qc.passed).toBe(false);
    expect(runFluorescenceAssay(assay, { max_cv: 0.2 }).qc.passed).toBe(true);

    const inclusive = runFluorescenceAssay(input({
      samples: [sample({ intensity_au: 100, replicates: [95, 105] })],
    }));
    expect(inclusive.qc.passed).toBe(true);
  });

  it("handles zero-mean replicate sets deterministically", () => {
    const zero = runFluorescenceAssay(input({
      samples: [sample({ intensity_au: 0, replicates: [0, 0, 0] })],
    }));
    const mixed = runFluorescenceAssay(input({
      samples: [sample({ intensity_au: 0, replicates: [-1, 1] })],
    }));

    expect(zero.qc.passed).toBe(true);
    expect(mixed.qc.passed).toBe(false);
  });

  it("fails overall QC for a failed control without failing sample QC", () => {
    const result = runFluorescenceAssay(input({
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
    expect(() => runFluorescenceAssay(input({ protocol_sha256: "not-a-hash" })))
      .toThrow(/protocol_sha256/);
    expect(() => runFluorescenceAssay(input({ protocol_sha256: "A".repeat(64) })))
      .toThrow(/protocol_sha256/);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "fails closed on non-finite intensity %s",
    (intensity_au) => {
      expect(() => runFluorescenceAssay(input({ samples: [sample({ intensity_au })] })))
        .toThrow(/intensity_au must be finite/);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "fails closed on non-finite replicate %s",
    (replicate) => {
      expect(() => runFluorescenceAssay(input({
        samples: [sample({ replicates: [1000, replicate] })],
      }))).toThrow(/replicates must contain only finite numbers/);
    },
  );

  it("rejects an explicitly empty replicate array as malformed", () => {
    expect(() => runFluorescenceAssay(input({ samples: [sample({ replicates: [] })] })))
      .toThrow(/replicates must be a non-empty array/);
  });

  it("generates deterministic raw hashes from canonical sample data", () => {
    const first = runFluorescenceAssay(input());
    const second = runFluorescenceAssay(input({
      samples: [{
        replicates: [999, 1000, 1001],
        intensity_au: 1000,
        sample_id: "sample-1",
      }],
    }));
    const expected = createHash("sha256").update(JSON.stringify({
      intensity_au: 1000,
      replicates: [999, 1000, 1001],
      sample_id: "sample-1",
    }), "utf8").digest("hex");

    expect(first.samples[0]?.raw_artifact.sha256).toBe(expected);
    expect(second.samples[0]?.raw_artifact.sha256).toBe(expected);
  });

  it("changes the generated raw hash when canonical sample data changes", () => {
    const first = runFluorescenceAssay(input());
    const second = runFluorescenceAssay(input({
      samples: [sample({ replicates: [998, 1000, 1001] })],
    }));

    expect(second.samples[0]?.raw_artifact.sha256).not.toBe(first.samples[0]?.raw_artifact.sha256);
  });

  it("derives a deterministic fluorescence assay ID", () => {
    const first = runFluorescenceAssay(input());
    const second = runFluorescenceAssay(input());
    expect(first.assay_id).toBe(second.assay_id);
    expect(first.assay_id).toMatch(/^fluorescence-[a-f0-9]{64}$/);
    expect(runFluorescenceAssay(input(), { assay_id: "assay-custom" }).assay_id)
      .toBe("assay-custom");
  });

  it("preserves provenance and metadata", () => {
    const metadata = { instrument: "offline-fixture", nested: { batch: 7 } };
    const result = runFluorescenceAssay(input({ provenance: "real", metadata }));
    expect(result.provenance).toBe("real");
    expect(result.metadata).toEqual(metadata);
  });

  it("fails closed on malformed top-level input", () => {
    for (const value of [null, [], {}, "assay"]) {
      expect(() => runFluorescenceAssay(malformed(value))).toThrow(FluorescenceAssayInputError);
    }
  });

  it("fails closed on malformed sample and control containers", () => {
    expect(() => runFluorescenceAssay(malformed({ ...input(), samples: {} })))
      .toThrow(/samples must be a non-empty array/);
    expect(() => runFluorescenceAssay(malformed({ ...input(), samples: [null] })))
      .toThrow(/samples\[0\] must be an object/);
    expect(() => runFluorescenceAssay(malformed({ ...input(), controls: {} })))
      .toThrow(/controls must be an array/);
    expect(() => runFluorescenceAssay(malformed({
      ...input(),
      controls: [{ control_id: "control-1", expected: "pass", observed: "pass", passed: "yes" }],
    }))).toThrow(/controls\[0\].passed must be boolean/);
  });

  it("fails closed on an invalid supplied raw hash, provenance, or metadata", () => {
    expect(() => runFluorescenceAssay(input({
      samples: [sample({ raw_sha256: "B".repeat(64) })],
    }))).toThrow(/raw_sha256/);
    expect(() => runFluorescenceAssay(malformed({ ...input(), provenance: "unknown" })))
      .toThrow(/provenance/);
    expect(() => runFluorescenceAssay(malformed({ ...input(), metadata: [] })))
      .toThrow(/metadata must be an object/);
  });

  it("fails closed on invalid options", () => {
    expect(() => runFluorescenceAssay(input(), { max_cv: -1 })).toThrow(/max_cv/);
    expect(() => runFluorescenceAssay(input(), { max_cv: Number.NaN })).toThrow(/max_cv/);
    expect(() => runFluorescenceAssay(input(), { assay_id: "" })).toThrow(/assay_id/);
    expect(() => runFluorescenceAssay(input(), malformed(null) as never))
      .toThrow(/options must be an object/);
  });

  it("does not mutate input arrays or objects", () => {
    const source = input();
    const snapshot = structuredClone(source);
    runFluorescenceAssay(source);
    expect(source).toEqual(snapshot);
  });
});
