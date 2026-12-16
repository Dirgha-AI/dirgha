import { describe, expect, it } from "vitest";
import { validateProtocol } from "../../lab-contracts/src/index.js";
import {
  ASSAY_TEMPLATE_SCHEMA,
  AssayTemplateInputError,
  buildFluorescenceTemplate,
  buildThermostabilityTemplate,
  getAssayTemplate,
  listAssayTemplates,
} from "../src/index.js";

const SHA256 = /^[a-f0-9]{64}$/;

function options(overrides: Partial<Parameters<typeof buildThermostabilityTemplate>[0]> = {}) {
  return { replicates: 3, sampleIds: ["sample-1", "sample-2"], ...overrides };
}

describe("buildThermostabilityTemplate", () => {
  it("generates a contract-valid protocol with metadata", () => {
    const { protocol, metadata } = buildThermostabilityTemplate(options());

    expect(validateProtocol(protocol)).toEqual([]);
    expect(protocol.schema).toBe("dirgha.lab.protocol/1");
    expect(protocol.protocol_id).toBe("thermostability-standard");
    expect(protocol.version).toBe("1.0.0");
    expect(protocol.steps.map((step) => step.id)).toEqual([
      "prepare-samples",
      "load-controls",
      "run-thermal-ramp",
      "acquire-data",
      "review-qc",
    ]);
    expect(metadata.schema).toBe(ASSAY_TEMPLATE_SCHEMA);
    expect(metadata.template_id).toBe("thermostability-standard");
    expect(metadata.family).toBe("thermostability");
    expect(metadata.replicates).toBe(3);
    expect(metadata.sample_count).toBe(2);
    expect(metadata.sample_ids).toEqual(["sample-1", "sample-2"]);
    expect(metadata.includes_control).toBe(true);
    expect(metadata.step_count).toBe(protocol.steps.length);
    expect(metadata.protocol_sha256).toMatch(SHA256);
  });

  it("omits the control step when includeControl is false", () => {
    const withControl = buildThermostabilityTemplate(options());
    const withoutControl = buildThermostabilityTemplate(options({ includeControl: false }));

    expect(withoutControl.protocol.steps.some((step) => step.id === "load-controls")).toBe(false);
    expect(withoutControl.metadata.includes_control).toBe(false);
    expect(withoutControl.metadata.step_count).toBe(withControl.metadata.step_count - 1);
    expect(withoutControl.metadata.protocol_sha256).not.toBe(withControl.metadata.protocol_sha256);
    expect(validateProtocol(withoutControl.protocol)).toEqual([]);
  });

  it("parameterizes replicate count through every affected field", () => {
    const two = buildThermostabilityTemplate(options({ replicates: 2 }));
    const five = buildThermostabilityTemplate(options({ replicates: 5 }));

    expect(two.metadata.replicates).toBe(2);
    expect(five.metadata.replicates).toBe(5);
    expect(two.protocol.parameters.replicates).toBe(2);
    expect(five.protocol.parameters.replicates).toBe(5);
    expect(two.protocol.steps.find((step) => step.id === "prepare-samples")?.parameters.replicates).toBe(2);
    expect(five.protocol.steps.find((step) => step.id === "prepare-samples")?.parameters.replicates).toBe(5);
    expect(two.protocol.steps.find((step) => step.id === "run-thermal-ramp")?.parameters.replicates).toBe(2);
    expect(five.protocol.steps.find((step) => step.id === "run-thermal-ramp")?.parameters.replicates).toBe(5);
    expect(two.metadata.protocol_sha256).not.toBe(five.metadata.protocol_sha256);
  });

  it("parameterizes sample IDs and keeps them ordered", () => {
    const single = buildThermostabilityTemplate(options({ sampleIds: ["only"] }));
    const many = buildThermostabilityTemplate(options({ sampleIds: ["z", "a", "m"] }));

    expect(single.metadata.sample_ids).toEqual(["only"]);
    expect(many.metadata.sample_ids).toEqual(["z", "a", "m"]);
    expect(many.metadata.sample_count).toBe(3);
    expect(many.protocol.steps.find((step) => step.id === "prepare-samples")?.parameters.sample_ids)
      .toEqual(["z", "a", "m"]);
    expect(single.metadata.protocol_sha256).not.toBe(many.metadata.protocol_sha256);
  });

  it("is deterministic for identical options", () => {
    const first = buildThermostabilityTemplate(options());
    const second = buildThermostabilityTemplate(options());
    expect(first).toEqual(second);
  });

  it.each([
    ["fractional replicates", { replicates: 2.5 }],
    ["zero replicates", { replicates: 0 }],
    ["one replicate", { replicates: 1 }],
    ["NaN replicates", { replicates: Number.NaN }],
    ["infinite replicates", { replicates: Number.POSITIVE_INFINITY }],
    ["empty sample IDs", { sampleIds: [] }],
    ["duplicate sample IDs", { sampleIds: ["a", "a"] }],
    ["empty sample ID", { sampleIds: ["a", " "] }],
    ["non-array sample IDs", { sampleIds: "a" }],
  ])("fails closed on %s", (_label, overrides) => {
    expect(() => buildThermostabilityTemplate(options(overrides as never)))
      .toThrow(AssayTemplateInputError);
  });

  it("fails closed on malformed options", () => {
    expect(() => buildThermostabilityTemplate(null as never)).toThrow(/must be an object/);
    expect(() => buildThermostabilityTemplate(options({ includeControl: "yes" as never })))
      .toThrow(/includeControl/);
  });
});

describe("buildFluorescenceTemplate", () => {
  it("generates a contract-valid fluorescence protocol", () => {
    const { protocol, metadata } = buildFluorescenceTemplate(options({ includeControl: false }));

    expect(validateProtocol(protocol)).toEqual([]);
    expect(protocol.protocol_id).toBe("fluorescence-standard");
    expect(protocol.steps.map((step) => step.id)).toEqual([
      "prepare-samples",
      "run-fluorescence",
      "acquire-data",
      "review-qc",
    ]);
    expect(metadata.family).toBe("fluorescence");
    expect(metadata.includes_control).toBe(false);
  });

  it("shares the same validation rules as the thermostability template", () => {
    expect(() => buildFluorescenceTemplate(options({ replicates: 1 }))).toThrow(AssayTemplateInputError);
    expect(() => buildFluorescenceTemplate(options({ sampleIds: [] }))).toThrow(AssayTemplateInputError);
  });
});

describe("assay template registry", () => {
  it("lists templates in deterministic ID order", () => {
    const first = listAssayTemplates();
    const second = listAssayTemplates();

    expect(first.map((template) => template.id)).toEqual([
      "fluorescence-standard",
      "thermostability-standard",
    ]);
    expect(first).toEqual(second);
  });

  it("filters by family", () => {
    expect(listAssayTemplates("fluorescence").map((template) => template.id))
      .toEqual(["fluorescence-standard"]);
    expect(listAssayTemplates("thermostability").map((template) => template.id))
      .toEqual(["thermostability-standard"]);
    expect(() => listAssayTemplates("unknown" as never)).toThrow(AssayTemplateInputError);
  });

  it("looks up templates by ID and builds valid protocols", () => {
    const template = getAssayTemplate("thermostability-standard");
    expect(template.family).toBe("thermostability");

    const { protocol } = template.build(options());
    expect(validateProtocol(protocol)).toEqual([]);
  });

  it("fails closed on unknown or empty IDs", () => {
    expect(() => getAssayTemplate("unknown")).toThrow(/unknown assay template/);
    expect(() => getAssayTemplate("")).toThrow(/non-empty string/);
  });
});
