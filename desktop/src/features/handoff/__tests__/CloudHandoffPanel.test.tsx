import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CloudHandoffPanel } from "../CloudHandoffPanel";
import type { CloudHandoffTransport } from "../cloudHandoff";
import { buildSessionHandoff } from "../handoffBundle";
import { source } from "./fixtures";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, unknown>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ""),
      ),
  }),
}));

const now = () => new Date("2026-12-02T12:00:00.000Z");

function bundle() {
  return buildSessionHandoff(source());
}

function renderPanel(
  overrides: Partial<Parameters<typeof CloudHandoffPanel>[0]> = {},
) {
  return render(<CloudHandoffPanel bundle={bundle()} now={now} {...overrides} />);
}

function sendButton(): HTMLButtonElement {
  return screen.getByRole("button", {
    name: /Hand off to cloud|Handing off/,
  }) as HTMLButtonElement;
}

afterEach(() => {
  cleanup();
});

describe("no cloud target configured", () => {
  it("says what is missing and cannot be pressed into a fake success", () => {
    const transport = vi.fn<CloudHandoffTransport>(async () => ({
      handoffId: "job-1",
    }));
    renderPanel({ transport });
    expect(
      screen.getByText(/Cloud handoff unavailable/).textContent,
    ).toContain("No cloud target is configured");
    expect(screen.queryByRole("status")).toBeNull();
    expect(sendButton().disabled).toBe(true);
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses an http target instead of sending in the clear", () => {
    renderPanel({
      target: { endpoint: "http://cloud.example.com" },
      transport: vi.fn<CloudHandoffTransport>(async () => ({
        handoffId: "job-1",
      })),
    });
    expect(screen.getByText(/Cloud handoff unavailable/).textContent).toContain(
      "https",
    );
    expect(sendButton().disabled).toBe(true);
  });
});

describe("cloud target configured", () => {
  it("hands off and reports the cloud's own handoff id", async () => {
    const transport = vi.fn<CloudHandoffTransport>(async () => ({
      handoffId: "job-42",
    }));
    renderPanel({
      target: { endpoint: "https://cloud.example.com", label: "Cloud" },
      transport,
    });
    expect(screen.queryByText(/unavailable/)).toBeNull();
    fireEvent.click(sendButton());
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("job-42"),
    );
    expect(transport).toHaveBeenCalledOnce();
  });

  it("reports a transport failure as an error, never as success", async () => {
    renderPanel({
      target: { endpoint: "https://cloud.example.com" },
      transport: vi.fn<CloudHandoffTransport>(async () => {
        throw new Error("network unreachable");
      }),
    });
    fireEvent.click(sendButton());
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "network unreachable",
      ),
    );
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("rejects a receipt without a handoff id", async () => {
    renderPanel({
      target: { endpoint: "https://cloud.example.com" },
      transport: vi.fn<CloudHandoffTransport>(async () => ({}) as never),
    });
    fireEvent.click(sendButton());
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "without a handoff id",
      ),
    );
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("cloud panel without a bundle", () => {
  it("renders nothing when the Session cannot be exported", () => {
    const { container } = render(
      <CloudHandoffPanel
        bundle={null}
        target={{ endpoint: "https://cloud.example.com" }}
        transport={vi.fn<CloudHandoffTransport>()}
        now={now}
      />,
    );
    expect(container.textContent).toBe("");
  });
});
