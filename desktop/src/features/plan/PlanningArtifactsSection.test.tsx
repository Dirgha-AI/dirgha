import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { createPlanningArtifact } from "./planningArtifacts";
import { PLANNING_ARTIFACTS_STORAGE_KEY } from "./planningArtifactStore";
import { PlanningArtifactsSection } from "./PlanningArtifactsSection";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
  window.localStorage.clear();
});
afterEach(cleanup);

it("mounts the panel with the artifacts persisted locally", () => {
  const spec = createPlanningArtifact({
    id: "a-1",
    kind: "spec",
    title: "Refund flow",
    at: "2027-01-01T00:00:00Z",
  });
  window.localStorage.setItem(
    PLANNING_ARTIFACTS_STORAGE_KEY,
    JSON.stringify([spec]),
  );
  render(<PlanningArtifactsSection />);
  expect(screen.getByText("Planning artifacts (1)")).toBeTruthy();
  expect(screen.getByText("Refund flow")).toBeTruthy();
});

it("shows the empty state when nothing is stored", () => {
  render(<PlanningArtifactsSection />);
  expect(screen.getByText(/No planning artifacts yet/)).toBeTruthy();
});
