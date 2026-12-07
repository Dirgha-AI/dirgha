import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Project } from "../../../generated/app-server";
import type { ClientRuntime } from "../../../rpc/contracts";
import type { SettingsSectionProps } from "../settingsSections";
import { HooksSection } from "./HooksSection";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string) => fallback,
  }),
}));

afterEach(cleanup);

const project = {
  id: "project-1",
  canonicalPath: "/workspace/project",
  displayName: "Project",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-01T09:00:00Z",
  updatedAt: "2026-12-01T09:00:00Z",
  lastOpenedAt: "2026-12-01T09:00:00Z",
} as Project;

function renderSection(request: ReturnType<typeof vi.fn>) {
  const runtime = { request } as unknown as ClientRuntime;
  const props = {
    runtime,
    project,
    settings: null,
    busy: false,
    scope: "user",
    onRefresh: async () => {},
    onUpdate: async () => true,
  } as unknown as SettingsSectionProps;
  return render(<HooksSection {...props} />);
}

const sidecarResult = {
  events: ["before_turn", "after_turn", "before_tool_call", "after_tool_call"],
  hooks: {
    before_turn: [{ command: "echo start", origin: "user" }],
    after_turn: [],
    before_tool_call: [
      { command: "./audit.sh", matcher: "fs_write", origin: "project" },
    ],
    after_tool_call: [],
  },
  projectHooksDisabledDueToTrust: false,
  userConfigPath: "/home/u/.dirgha/config.json",
  projectConfigPath: null,
};

describe("HooksSection", () => {
  it("lists sidecar hooks grouped by event with origin badges and matcher", async () => {
    const request = vi.fn(async () => sidecarResult);
    renderSection(request);

    expect(await screen.findByText("echo start")).toBeTruthy();
    expect(screen.getByText("./audit.sh")).toBeTruthy();
    expect(screen.getByText("fs_write")).toBeTruthy();
    expect(screen.getByText("User")).toBeTruthy();
    expect(screen.getByText("Project")).toBeTruthy();
    expect(screen.getByText("before_turn")).toBeTruthy();
    expect(screen.getByText("before_tool_call")).toBeTruthy();
    expect(request).toHaveBeenCalledWith("hooks/list", {
      projectId: "project-1",
    });
    // Read-only boundary is stated, and no execution control exists.
    expect(screen.getByText(/dirgha hooks test/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /execute|run hook/i })).toBeNull();
  });

  it("normalises the DeepCode flat HookInfo[] shape", async () => {
    const request = vi.fn(async () => ({
      hooks: [
        {
          eventName: "before_turn",
          matcher: null,
          command: "project-cmd",
          timeoutSeconds: 10,
          source: "project",
          sourcePath: "/workspace/project/.deepcode/hooks.json",
          displayOrder: 0,
          statusMessage: null,
        },
      ],
      warnings: [],
      truncated: false,
      projectHooks: { digest: "d", approvedDigest: "d", status: "approved" },
    }));
    renderSection(request);

    expect(await screen.findByText("project-cmd")).toBeTruthy();
    expect(screen.getByText("Project")).toBeTruthy();
    expect(screen.queryByText(/matcher/)).toBeNull();
  });

  it("shows the empty state with where hooks are defined and the CLI equivalent", async () => {
    const request = vi.fn(async () => ({
      ...sidecarResult,
      hooks: {
        before_turn: [],
        after_turn: [],
        before_tool_call: [],
        after_tool_call: [],
      },
    }));
    renderSection(request);

    expect(await screen.findByText(/No hooks configured/)).toBeTruthy();
    expect(screen.getAllByText("/home/u/.dirgha/config.json").length).toBeGreaterThan(0);
    expect(screen.getByText("dirgha hooks list")).toBeTruthy();
  });

  it("shows the trust-disabled note when project hooks are gated", async () => {
    const request = vi.fn(async () => ({
      ...sidecarResult,
      projectHooksDisabledDueToTrust: true,
      projectConfigPath: "/workspace/project/.dirgha/config.json",
    }));
    renderSection(request);

    expect(
      await screen.findByText(/Project hooks are disabled/),
    ).toBeTruthy();
    expect(
      screen.getAllByText("/workspace/project/.dirgha/config.json").length,
    ).toBeGreaterThan(0);
  });

  it("shows a retryable error and recovers on retry", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("sidecar exploded"))
      .mockResolvedValue(sidecarResult);
    renderSection(request);

    expect(await screen.findByText(/sidecar exploded/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("echo start")).toBeTruthy());
    expect(request).toHaveBeenCalledTimes(2);
  });
});
