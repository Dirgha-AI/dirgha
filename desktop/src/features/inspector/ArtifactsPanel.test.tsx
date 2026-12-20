import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Artifact, Turn } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ArtifactsPanel } from "./ArtifactsPanel";

initI18n();
__setLocaleForTests("en");

function artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    threadId: "thread-1",
    turnId: "turn-1",
    workflowRunId: "wf-1",
    kind: "report",
    name: "report.html",
    mediaType: "text/html",
    storagePath: "runs/wf-1/report.html",
    byteSize: 42,
    metadata: {},
    createdAt: "2026-11-24T10:00:00Z",
    ...overrides,
  };
}

function turn(id: string, ordinal: number): Turn {
  return {
    id,
    threadId: "thread-1",
    ordinal,
    prompt: `turn ${ordinal}`,
    status: "completed",
    stopReason: null,
    errorCode: null,
    errorMessage: null,
    startedAt: "2026-11-24T09:00:00Z",
    completedAt: "2026-11-24T09:30:00Z",
  };
}

const older = artifact({
  id: "art-older",
  turnId: "turn-1",
  name: "older.html",
  createdAt: "2026-11-24T10:00:00Z",
});
const newer = artifact({
  id: "art-newer",
  turnId: "turn-2",
  name: "newer.html",
  createdAt: "2026-11-24T11:00:00Z",
});
const fresh = artifact({
  id: "art-fresh",
  turnId: "turn-2",
  name: "fresh.html",
  createdAt: "2026-11-24T12:00:00Z",
});

function panelRuntime(
  listResult: unknown = { artifacts: [] },
): { request: ReturnType<typeof vi.fn>; runtime: ClientRuntime } {
  const request = vi.fn(async (method: string) => {
    switch (method) {
      case "artifact/list":
        return listResult;
      case "artifact/read":
        return {
          artifact: newer,
          content: "<p>preview</p>",
          directory: false,
          truncated: false,
          nextOffset: null,
        };
      case "browser/proof/list":
        return { proofs: [] };
      default:
        throw new Error(method);
    }
  });
  return { request, runtime: { request } as unknown as ClientRuntime };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ArtifactsPanel grouping", () => {
  it("groups artifacts by turn, newest first, and collapses each group", () => {
    const { runtime } = panelRuntime();
    render(
      <ArtifactsPanel
        runtime={runtime}
        threadId="thread-1"
        turns={[turn("turn-1", 1), turn("turn-2", 2)]}
        workflow={null}
        artifacts={[older, newer]}
      />,
    );

    const headers = screen.getAllByRole("button", { name: /^Turn \d/ });
    expect(headers).toHaveLength(2);
    expect(headers[0]?.textContent).toContain("Turn 2");
    expect(headers[1]?.textContent).toContain("Turn 1");

    const groupHeader = screen.getByRole("button", { name: /^Turn 2/ });
    expect(groupHeader.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(groupHeader);
    expect(groupHeader.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /newer\.html/ })).toBeNull();
    expect(screen.getByRole("button", { name: /older\.html/ })).toBeTruthy();
    fireEvent.click(groupHeader);
    expect(screen.getByRole("button", { name: /newer\.html/ })).toBeTruthy();
  });

  it("labels a turn by its short id when the turn list has not loaded", () => {
    const { runtime } = panelRuntime();
    render(
      <ArtifactsPanel
        runtime={runtime}
        workflow={null}
        artifacts={[artifact({ turnId: "turn-abcdef123456" })]}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Turn turn-abc/ }),
    ).toBeTruthy();
  });

  it("shows the empty state when there are no artifacts", () => {
    const { runtime } = panelRuntime();
    render(<ArtifactsPanel runtime={runtime} workflow={null} artifacts={[]} />);
    expect(
      screen.getByText("Verified workflow outputs will appear here."),
    ).toBeTruthy();
  });
});

describe("ArtifactsPanel refresh", () => {
  it("merges new artifacts without losing scroll, groups or the open preview", async () => {
    const { request, runtime } = panelRuntime({
      artifacts: [older, newer, fresh],
    });
    render(
      <ArtifactsPanel
        runtime={runtime}
        threadId="thread-1"
        turns={[turn("turn-1", 1), turn("turn-2", 2)]}
        workflow={null}
        artifacts={[older, newer]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /newer\.html/ }));
    await screen.findByTitle("Rendered preview");

    const turnOne = screen.getByRole("button", { name: /^Turn 1/ });
    fireEvent.click(turnOne);
    expect(turnOne.getAttribute("aria-expanded")).toBe("false");

    const panel = screen.getByTestId("artifacts-panel");
    panel.scrollTop = 240;

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(
      await screen.findByRole("button", { name: /fresh\.html/ }),
    ).toBeTruthy();
    expect(request).toHaveBeenCalledWith("artifact/list", {
      threadId: "thread-1",
    });
    expect(panel.scrollTop).toBe(240);
    expect(turnOne.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTitle("Rendered preview")).toBeTruthy();
  });

  it("reports a failed refresh without dropping the list", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "artifact/list") throw new Error("daemon offline");
      if (method === "browser/proof/list") return { proofs: [] };
      throw new Error(method);
    });
    const runtime = { request } as unknown as ClientRuntime;
    render(
      <ArtifactsPanel
        runtime={runtime}
        threadId="thread-1"
        workflow={null}
        artifacts={[older]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("daemon offline");
    expect(screen.getByRole("button", { name: /older\.html/ })).toBeTruthy();
  });

  it("picks up artifacts delivered by the live thread stream", () => {
    const { runtime } = panelRuntime();
    const view = render(
      <ArtifactsPanel runtime={runtime} workflow={null} artifacts={[older]} />,
    );
    view.rerender(
      <ArtifactsPanel
        runtime={runtime}
        workflow={null}
        artifacts={[older, fresh]}
      />,
    );
    expect(screen.getByRole("button", { name: /fresh\.html/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /older\.html/ })).toBeTruthy();
  });
});

describe("ArtifactsPanel widths", () => {
  // jsdom has no layout engine, so these are structural checks at each
  // supported pane width: the same controls and renderers must exist and
  // nothing may disappear at the narrow end. Pixel checks belong to the
  // Playwright pass.
  it.each([320, 768, 1440])("keeps every control at %ipx", async (width) => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: width,
    });
    const { runtime } = panelRuntime();
    render(
      <div style={{ width }}>
        <ArtifactsPanel
          runtime={runtime}
          threadId="thread-1"
          turns={[turn("turn-1", 1), turn("turn-2", 2)]}
          workflow={null}
          artifacts={[older, newer]}
        />
      </div>,
    );
    expect(screen.getByTestId("artifacts-panel")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Turn \d/ })).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: /newer\.html/ }));
    await waitFor(() =>
      expect(screen.getByTitle("Rendered preview")).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy path" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });
});
