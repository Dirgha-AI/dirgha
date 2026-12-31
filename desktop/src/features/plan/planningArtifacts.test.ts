import { describe, expect, it } from "vitest";

import {
  createPlanningArtifact,
  exportPlanningArtifactsMarkdown,
  planningArtifactMarkdown,
  restorePlanningArtifactVersion,
  updatePlanningArtifact,
} from "./planningArtifacts";

describe("typed planning artifacts", () => {
  it("creates a typed document with a first agent version", () => {
    const spec = createPlanningArtifact({
      id: "a-1",
      kind: "spec",
      title: "Refund flow",
      body: "Draft body",
      at: "2027-01-01T00:00:00Z",
    });
    expect(spec.kind).toBe("spec");
    expect(spec.status).toBe("todo");
    expect(spec.versions).toHaveLength(1);
    expect(spec.versions[0]?.provenance).toBe("agent");
    expect(spec.versions[0]?.version).toBe(1);
  });

  it("appends a provenance-labelled version only when content changes", () => {
    const ticket = createPlanningArtifact({
      id: "t-1",
      kind: "ticket",
      title: "Add filters",
      parentId: "a-1",
      at: "2027-01-01T00:00:00Z",
    });
    const unchanged = updatePlanningArtifact(
      ticket,
      { title: "Add filters" },
      "user",
      "2027-01-01T00:05:00Z",
    );
    expect(unchanged).toBe(ticket);

    const moved = updatePlanningArtifact(
      ticket,
      { status: "in_progress", body: "Started" },
      "user",
      "2027-01-01T00:10:00Z",
    );
    expect(moved.status).toBe("in_progress");
    expect(moved.versions).toHaveLength(2);
    expect(moved.versions[1]).toMatchObject({
      version: 2,
      provenance: "user",
      body: "Started",
    });
  });

  it("restores an earlier version by appending it back as restored", () => {
    const spec = createPlanningArtifact({
      id: "a-1",
      kind: "spec",
      title: "Refund flow",
      body: "v1",
      at: "2027-01-01T00:00:00Z",
    });
    const edited = updatePlanningArtifact(
      spec,
      { body: "v2" },
      "agents",
      "2027-01-01T00:10:00Z",
    );
    const restored = restorePlanningArtifactVersion(
      edited,
      1,
      "2027-01-01T00:20:00Z",
    );
    expect(restored.body).toBe("v1");
    expect(restored.versions).toHaveLength(3);
    expect(restored.versions[2]).toMatchObject({
      version: 3,
      provenance: "restored",
      body: "v1",
    });
    // An unknown version is a no-op, never a silent reset.
    expect(restorePlanningArtifactVersion(edited, 99, "x")).toBe(edited);
  });

  it("exports one document as Markdown with front matter", () => {
    const spec = createPlanningArtifact({
      id: "a-1",
      kind: "spec",
      title: "Refund flow",
      body: "Draft body",
      at: "2027-01-01T00:00:00Z",
    });
    const markdown = planningArtifactMarkdown(spec);
    expect(markdown).toContain("kind: spec");
    expect(markdown).toContain("status: todo");
    expect(markdown).toContain("version: 1");
    expect(markdown).toContain("# Refund flow");
    expect(markdown).toContain("Draft body");
  });

  it("exports a plan bundle with children nested under their parent", () => {
    const spec = createPlanningArtifact({
      id: "a-1",
      kind: "spec",
      title: "Refund flow",
      at: "2027-01-01T00:00:00Z",
    });
    const ticket = createPlanningArtifact({
      id: "t-1",
      kind: "ticket",
      title: "Add filters",
      parentId: "a-1",
      at: "2027-01-01T00:01:00Z",
    });
    const orphan = createPlanningArtifact({
      id: "o-1",
      kind: "story",
      title: "Lost parent",
      parentId: "missing",
      at: "2027-01-01T00:02:00Z",
    });
    const bundle = exportPlanningArtifactsMarkdown([ticket, spec, orphan]);
    expect(bundle.indexOf("# Refund flow")).toBeLessThan(
      bundle.indexOf("## Add filters"),
    );
    expect(bundle).toContain("# Lost parent");
  });
});
