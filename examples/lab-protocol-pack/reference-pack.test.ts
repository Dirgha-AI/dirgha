import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { LabWorkcell } from "../../packages/lab-contracts/src/index.js";
import {
  createProtocolPackSubmission,
  loadProtocolPack,
  reviewProtocolPack,
  validateProtocolPackSubmission,
} from "../../packages/lab-packs/src/index.js";

const manifestPath = new URL("./protocol-pack.json", import.meta.url);
const workcellPath = new URL("../lab-workcell/workcell.json", import.meta.url);

describe("offline protocol pack example", () => {
  it("loads and reviews the embedded reference thermostability protocol", () => {
    const manifest = loadProtocolPack(manifestPath);
    expect(manifest.pack_id).toBe("reference-thermostability");
    expect(manifest.protocols).toHaveLength(1);
    expect(manifest.protocols[0]?.protocol_id).toBe("thermostability-reference-v1");

    const report = reviewProtocolPack(manifest);
    expect(report.passed).toBe(true);
    expect(report.checks.find((check) => check.id === "workcells.compile")?.status).toBe("skipped");
  });

  it("compiles the embedded protocol against the reference workcell", () => {
    const manifest = loadProtocolPack(manifestPath);
    const workcell = JSON.parse(readFileSync(workcellPath, "utf8")) as LabWorkcell;
    const report = reviewProtocolPack(manifest, { workcells: [workcell] });
    expect(report.passed).toBe(true);
    expect(report.checks.find((check) => check.id === "compile.0.0")).toMatchObject({
      status: "passed",
      details: ["4 action(s) compiled"],
    });
  });

  it("creates a deterministic local submission bundle", () => {
    const manifest = loadProtocolPack(manifestPath);
    const workcell = JSON.parse(readFileSync(workcellPath, "utf8")) as LabWorkcell;
    const first = createProtocolPackSubmission(manifest, { workcells: [workcell] });
    const second = createProtocolPackSubmission(manifest, { workcells: [workcell] });
    expect(first.status).toBe("ready-for-review");
    expect(first.review.passed).toBe(true);
    expect(first.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toEqual(first);
    expect(validateProtocolPackSubmission(first)).toEqual([]);
  });
});
