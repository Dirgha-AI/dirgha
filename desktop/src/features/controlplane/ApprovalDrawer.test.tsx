import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ApprovalRecord } from "./controlPlaneContract";
import { ApprovalDrawer } from "./ApprovalDrawer";

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "bash",
    action: "shell.run",
    target: "git push origin main",
    input: { command: "git push origin main" },
    hostDigest: "ab".repeat(32),
    ruleId: "s2-push",
    ttlSeconds: 45,
    requestedAt: "2026-11-30T07:00:00.000Z",
    expiresAt: "2026-11-30T07:00:45.000Z",
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    decisionSignature: null,
    secondsRemaining: 45,
    ...overrides,
  };
}

const props = {
  deciding: null,
  notice: null,
  offsetMs: 0,
  onDecide: () => undefined,
};

describe("ApprovalDrawer", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(cleanup);

  it("counts the window down and offers a decision", () => {
    const now = Date.parse("2026-11-30T07:00:31.000Z");
    render(<ApprovalDrawer approval={approval()} nowMs={now} {...props} />);
    expect(screen.getByText("14s")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Approve once/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Refuse/ })).toBeTruthy();
  });

  it("states an expired window instead of offering a button that can only 410", () => {
    const now = Date.parse("2026-11-30T07:00:50.000Z");
    render(<ApprovalDrawer approval={approval()} nowMs={now} {...props} />);
    expect(screen.getByText(/410/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve once/ })).toBeNull();
  });

  it("bounds a very long argument list behind an expand control", () => {
    const longInput = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`key_${index}`, `value_${index}`]),
    );
    render(
      <ApprovalDrawer approval={approval({ input: longInput })} nowMs={Date.parse("2026-11-30T07:00:10.000Z")} {...props} />,
    );
    expect(screen.getByRole("button", { name: /Show all \d+ lines/ })).toBeTruthy();
  });

  it("shows the host digest and the approval id", () => {
    render(<ApprovalDrawer approval={approval()} nowMs={Date.parse("2026-11-30T07:00:10.000Z")} {...props} />);
    expect(screen.getByText("apr_1")).toBeTruthy();
    expect(screen.getByText(/abababab/)).toBeTruthy();
  });

  it("reports a signed approval with who signed it", () => {
    render(
      <ApprovalDrawer
        approval={approval({
          status: "approved",
          decidedAt: "2026-11-30T07:00:20.000Z",
          decidedBy: "usr_9",
          decisionSignature: "ed25519:abc",
        })}
        nowMs={Date.parse("2026-11-30T07:00:31.000Z")}
        {...props}
      />,
    );
    expect(screen.getByText(/usr_9/)).toBeTruthy();
    expect(screen.getByText("ed25519:abc")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve once/ })).toBeNull();
  });
});
