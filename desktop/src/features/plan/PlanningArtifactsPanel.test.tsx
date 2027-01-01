import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import {
  createPlanningArtifact,
  updatePlanningArtifact,
} from "./planningArtifacts";
import { PlanningArtifactsPanel } from "./PlanningArtifactsPanel";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

function spec() {
  const created = createPlanningArtifact({
    id: "a-1",
    kind: "spec",
    title: "Refund flow",
    body: "v1 body",
    at: "2027-01-01T00:00:00Z",
  });
  return updatePlanningArtifact(
    created,
    { body: "v2 body" },
    "agent",
    "2027-01-01T00:10:00Z",
  );
}

it("lists typed artifacts with status, versions and Markdown export", () => {
  const onExport = vi.fn();
  render(
    <PlanningArtifactsPanel
      artifacts={[spec()]}
      now={() => "2027-01-01T00:20:00Z"}
      onChange={vi.fn()}
      onExport={onExport}
    />,
  );
  expect(screen.getByText("Planning artifacts (1)")).toBeTruthy();
  expect(screen.getByText("Refund flow")).toBeTruthy();
  expect(screen.getByText("Version history (2)")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  expect(onExport).toHaveBeenCalledWith(
    expect.stringContaining("kind: spec"),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Export all as Markdown" }),
  );
  expect(onExport).toHaveBeenCalledWith(
    expect.stringContaining("# Refund flow"),
  );
});

it("restores an earlier version as a new restored version", () => {
  const onChange = vi.fn();
  render(
    <PlanningArtifactsPanel
      artifacts={[spec()]}
      now={() => "2027-01-01T00:20:00Z"}
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Restore v1" }));
  const next = onChange.mock.calls[0]?.[0]?.[0];
  expect(next.body).toBe("v1 body");
  expect(next.versions).toHaveLength(3);
  expect(next.versions[2]).toMatchObject({
    version: 3,
    provenance: "restored",
  });
});

it("records a status change as a user version", () => {
  const onChange = vi.fn();
  render(
    <PlanningArtifactsPanel
      artifacts={[spec()]}
      now={() => "2027-01-01T00:20:00Z"}
      onChange={onChange}
    />,
  );
  fireEvent.change(screen.getByRole("combobox", { name: "Status for Refund flow" }), {
    target: { value: "done" },
  });
  const next = onChange.mock.calls[0]?.[0]?.[0];
  expect(next.status).toBe("done");
  expect(next.versions[2]).toMatchObject({ provenance: "user", status: "done" });
});
