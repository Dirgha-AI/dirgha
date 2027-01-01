import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Approval } from "../../generated/app-server";
import { ApprovalCard } from "./ApprovalCard";

function approval(request: Approval["request"], overrides: Partial<Approval> = {}): Approval {
  return {
    id: "apr-1",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    category: "command",
    status: "pending",
    request,
    decision: null,
    requestedAt: "2026-10-29T01:00:00Z",
    resolvedAt: null,
    ...overrides,
  };
}

describe("ApprovalCard", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(() => {
    cleanup();
    __setLocaleForTests("en");
  });

  it("names what allowing for the Session covers", () => {
    render(
      <ApprovalCard
        approval={approval({
          toolName: "bash",
          arguments: { command: "git status" },
          reason: "Running a command needs your approval.",
          sessionScope: {
            keys: ["cmd:git status"],
            target: "`git status …`",
            label: "Always allow `git status …` this session",
          },
        })}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Always allow `git status …` this Session" }),
    ).toBeTruthy();
    expect(screen.getByText("Running a command needs your approval.")).toBeTruthy();
  });

  it("names the scope in Chinese too", () => {
    __setLocaleForTests("zh-CN");
    render(
      <ApprovalCard
        approval={approval({
          toolName: "write",
          sessionScope: { keys: ["edits:/ws"], target: "edits in this workspace", label: "" },
        })}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "本次会话内始终允许 edits in this workspace" }),
    ).toBeTruthy();
    __setLocaleForTests("en");
  });

  it.each(["approved_once", "approved_session", "denied"] as const)(
    "sends the existing RPC decision %s from pending",
    (decision) => {
      const onRespond = vi.fn();
      render(
        <ApprovalCard approval={approval({ toolName: "bash" })} busy={false} onRespond={onRespond} />,
      );
      const label =
        decision === "approved_once"
          ? "Allow once"
          : decision === "approved_session"
            ? "Allow for Session"
            : "Deny";
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(onRespond).toHaveBeenCalledExactlyOnceWith("apr-1", decision);
    },
  );

  it("disables pending actions while busy", () => {
    const onRespond = vi.fn();
    render(
      <ApprovalCard approval={approval({ toolName: "bash" })} busy onRespond={onRespond} />,
    );
    for (const button of screen.getAllByRole("button")) {
      expect(button.hasAttribute("disabled")).toBe(true);
      fireEvent.click(button);
    }
    expect(onRespond).not.toHaveBeenCalled();
  });

  it.each([
    ["approved_once", "Allowed once"],
    ["approved_session", "Allowed for this Session"],
    ["denied", "Denied"],
    ["cancelled", "Cancelled"],
    ["expired", "Expired"],
  ] as const)("announces %s without exposing actions", (status, label) => {
    render(
      <ApprovalCard
        approval={{ ...approval({ toolName: "bash" }), status, resolvedAt: "2026-10-29T01:01:00Z" }}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    const outcome = screen.getByRole("status");
    expect(outcome.textContent).toBe(label);
    expect(outcome.getAttribute("aria-live")).toBe("polite");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it.each([undefined, null, "unexpected"])("fails closed for status %s", (status) => {
    const onRespond = vi.fn();
    render(
      <ApprovalCard
        approval={{ ...approval({ toolName: "bash" }), status } as Approval}
        busy={false}
        onRespond={onRespond}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe(
      "Approval status unavailable; no action is allowed.",
    );
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("keeps the generic label for a request without a scope", () => {
    render(
      <ApprovalCard
        approval={approval({ toolName: "bash", arguments: { command: "ls" } })}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Allow for Session" })).toBeTruthy();
  });

  it.each(["network", "destructive"] as const)(
    "shows the full command inline for %s requests",
    (category) => {
      const command = `curl https://example.test/${"x".repeat(5000)}`;
      const { container } = render(
        <ApprovalCard
          approval={approval({ toolName: "bash", arguments: { command } }, { category })}
          busy={false}
          onRespond={vi.fn()}
        />,
      );
      expect(container.querySelector("details")).toBeNull();
      expect(screen.queryByText("Review arguments")).toBeNull();
      const commandText = container.querySelector("pre")?.textContent ?? "";
      expect(commandText).toContain(`"command": "${command}"`);
      expect(commandText).not.toContain("truncated");
    },
  );

  it("keeps benign arguments behind the native keyboard-accessible expander", () => {
    render(
      <ApprovalCard
        approval={approval({ toolName: "bash", arguments: { command: "git status" } })}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText("Review arguments").closest("details")?.open).toBe(false);
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("states when the local request has no expiry", () => {
    render(
      <ApprovalCard
        approval={approval({ toolName: "bash" })}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText("No expiry set")).toBeTruthy();
  });

  it("shows the expiry and counts it down when the request carries one", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-29T01:00:30.000Z"));
    try {
      render(
        <ApprovalCard
          approval={approval({
            toolName: "bash",
            expiresAt: "2026-10-29T01:00:45.000Z",
          })}
          busy={false}
          onRespond={vi.fn()}
        />,
      );
      expect(screen.getByText(/Expires 2026-10-29T01:00:45.000Z/)).toBeTruthy();
      expect(screen.getByText(/Expires 2026-10-29T01:00:45.000Z/).parentElement?.textContent).toContain(
        "15s remaining",
      );
      expect(screen.queryByText("No expiry set")).toBeNull();
      act(() => vi.advanceTimersByTime(5_000));
      expect(screen.getByText(/Expires 2026-10-29T01:00:45.000Z/).parentElement?.textContent).toContain(
        "10s remaining",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds allow actions behind a paused plan, but never the deny", () => {
    const onRespond = vi.fn();
    render(
      <ApprovalCard
        approval={approval({ toolName: "bash" })}
        busy={false}
        onRespond={onRespond}
        planGate={{
          action: "pause",
          code: "plan_pending",
          reason: "Approve the plan before this call can run.",
        }}
      />,
    );

    const allow = screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement;
    const allowSession = screen.getByRole("button", {
      name: "Allow for Session",
    }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
    expect(allowSession.disabled).toBe(true);
    fireEvent.click(allow);
    fireEvent.click(allowSession);
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByText("Approve the plan before this call can run.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onRespond).toHaveBeenCalledExactlyOnceWith("apr-1", "denied");
  });

  it("keeps allow actions when the plan gate allows the call", () => {
    const onRespond = vi.fn();
    render(
      <ApprovalCard
        approval={approval({ toolName: "read_file" })}
        busy={false}
        onRespond={onRespond}
        planGate={{ action: "allow", code: "read_only_tool", reason: null }}
      />,
    );
    const allow = screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(false);
    fireEvent.click(allow);
    expect(onRespond).toHaveBeenCalledExactlyOnceWith("apr-1", "approved_once");
  });

  it.each([
    [
      { verdict: { Allow: { rule_checked: "read_only" } }, allowed: true },
      "Kernel gate: allow: read_only",
    ],
    [
      { verdict: { Deny: { rule_id: "L2", reason: "write outside workspace" } }, allowed: false },
      "Kernel gate: deny: write outside workspace",
    ],
    [
      { verdict: { DenyTimeout: { waited_ms: 5000 } }, allowed: false },
      "Kernel gate: escalate: timed out waiting for approval after 5000 ms",
    ],
  ])("shows the kernel gate verdict %s", (kernelGate, expected) => {
    render(
      <ApprovalCard
        approval={approval({ toolName: "bash" })}
        busy={false}
        onRespond={vi.fn()}
        kernelGate={kernelGate}
      />,
    );
    const gate = screen.getByRole("status");
    expect(gate.textContent).toBe(expected);
    expect(gate.getAttribute("data-kernel-gate")).toBe(
      expected.includes("allow") ? "allow" : expected.includes("deny") ? "deny" : "escalate",
    );
  });

  it("shows kernel_unavailable honestly", () => {
    render(
      <ApprovalCard
        approval={approval({ toolName: "bash" })}
        busy={false}
        onRespond={vi.fn()}
        kernelGate={{
          error: { code: "kernel_unavailable", message: "dirgha-native-host is not available" },
        }}
      />,
    );
    const gate = screen.getByRole("status");
    expect(gate.getAttribute("data-kernel-gate")).toBe("kernel_unavailable");
    expect(gate.textContent).toBe(
      "Kernel gate unavailable (kernel_unavailable): dirgha-native-host is not available",
    );
  });

  it("shows the gate verdict carried by the approval request", () => {
    render(
      <ApprovalCard
        approval={approval({
          toolName: "write",
          arguments: { file_path: "native-smoke.txt", content: "hello" },
          reason: "Changing files needs your approval.",
          kernelGate: {
            allowed: true,
            decision: "allow",
            label: "ALLOW",
            reason: "Lokahi-18-PASS",
            verdict: { Allow: { rule_checked: "Lokahi-18-PASS" } },
          },
        })}
        busy={false}
        onRespond={vi.fn()}
      />,
    );
    const gate = screen.getByRole("status");
    expect(gate.getAttribute("data-kernel-gate")).toBe("allow");
    expect(gate.textContent).toBe("Kernel gate: allow: Lokahi-18-PASS");
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });
});
