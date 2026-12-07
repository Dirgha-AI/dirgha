import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { ControlPlaneError } from "./controlPlaneClient";
import type { PolicyRecord } from "./controlPlaneContract";
import { PoliciesPanel } from "./PoliciesPanel";
import type { PolicyListState } from "./useControlPlane";

function policy(overrides: Partial<PolicyRecord> = {}): PolicyRecord {
  return {
    id: "pol_1",
    name: "Developer Safe",
    status: "signed",
    starterKey: "developer-safe",
    signerFingerprint: "SHA256:abc123",
    signedAt: "2026-12-01T00:00:00.000Z",
    manifestVersion: "1.1",
    expires: null,
    frameworks: ["EU-AI-ACT"],
    rules: [
      {
        tool: "fs_read",
        toolClass: "read",
        args: ["path"],
        pathScope: "workspace",
        denyCount: 0,
        maxMatches: null,
      },
      {
        tool: "shell",
        toolClass: "irreversible",
        args: ["command"],
        pathScope: null,
        denyCount: 2,
        maxMatches: null,
      },
    ],
    ...overrides,
  };
}

function list(overrides: Partial<PolicyListState> = {}): PolicyListState {
  return {
    policies: [],
    loading: false,
    error: null,
    reload: vi.fn(),
    ...overrides,
  };
}

describe("PoliciesPanel", () => {
  beforeAll(() => {
    initI18n();
  });

  afterEach(cleanup);

  it("says it is reading while the list is empty", () => {
    render(<PoliciesPanel list={list({ loading: true })} />);
    expect(screen.getByText("Reading the workspace policies…")).toBeTruthy();
  });

  it("names the failure and offers a retry", () => {
    const reload = vi.fn();
    render(
      <PoliciesPanel
        list={list({
          error: new ControlPlaneError("unreachable", "The control plane did not answer."),
          reload,
        })}
      />,
    );
    expect(screen.getByText("The control plane did not answer.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("says plainly when the workspace has no policies", () => {
    render(<PoliciesPanel list={list()} />);
    expect(screen.getByText("No policies in this workspace yet")).toBeTruthy();
  });

  it("lists active rules first and drafts as drafts, with their classes in words", () => {
    render(
      <PoliciesPanel
        list={list({
          policies: [
            policy({ id: "pol_draft", name: "Draft ideas", status: "draft", rules: [] }),
            policy(),
          ],
        })}
      />,
    );

    expect(screen.getByText("1 active · 1 draft · 2 tool rules")).toBeTruthy();
    const active = screen.getByText("Developer Safe");
    const draft = screen.getByText("Draft ideas");
    // Signed manifests lead; a draft is never presented as enforced.
    expect(
      active.compareDocumentPosition(draft) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText("Draft")).toBeTruthy();

    // Each rule carries its tool, its class word and what binds it.
    expect(screen.getByText("fs_read")).toBeTruthy();
    expect(screen.getByText("read")).toBeTruthy();
    expect(screen.getByText("paths: workspace")).toBeTruthy();
    expect(screen.getByText("shell")).toBeTruthy();
    expect(screen.getByText("irreversible")).toBeTruthy();
    expect(screen.getByText("2 deny patterns")).toBeTruthy();
  });
});
