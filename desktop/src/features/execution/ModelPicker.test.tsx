/**
 * WCAG 2.5.3 (label in name) for the composer's model trigger.
 *
 * The trigger shows the model on a <strong> and the reasoning effort on an
 * <em>. Its accessible name has to carry that same text: an aria-label of just
 * "Session model" made axe's label-content-name-mismatch fire on every render
 * (serious, one node per viewport and state).
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ModelPicker } from "./ModelPicker";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

// The catalog hook is optional and self-hides on failure, so an offline runtime
// still renders the trigger with its configured defaults.
const runtime = {
  request: vi.fn(async () => {
    throw new Error("offline in test");
  }),
  onNotification: vi.fn(async () => () => undefined),
} as unknown as ClientRuntime;

const thread = {
  id: "thread-1",
  projectId: "project-1",
  parentThreadId: null,
  title: "Session",
  mode: "code",
  status: "idle",
  model: "gpt-5",
  connectionId: null,
  reasoningEffort: "medium",
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: "/repo",
  worktreePath: null,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  archivedAt: null,
} as Thread;

it("includes the visible model and effort in the trigger's accessible name", () => {
  render(
    <ModelPicker
      runtime={runtime}
      project={null}
      thread={thread}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: (name) =>
      name.startsWith("Session model:") &&
      name.includes("gpt-5") &&
      name.includes("Medium"),
  });
  expect(trigger.textContent).toContain("gpt-5");
  expect(trigger.textContent).toContain("Medium");
});

it("names the configured-model fallback the same way it renders it", () => {
  render(
    <ModelPicker
      runtime={runtime}
      project={null}
      thread={null}
      settings={null}
      disabled={false}
      onChange={vi.fn()}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: (name) =>
      name.startsWith("Session model:") &&
      name.includes("Configured model") &&
      name.includes("Auto"),
  });
  expect(trigger.textContent).toContain("Configured model");
});
