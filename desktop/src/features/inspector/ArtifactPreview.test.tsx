import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Artifact } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ArtifactPreview, isRenderableArtifact } from "./ArtifactPreview";

function artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    threadId: "thread-1",
    turnId: "turn-1",
    workflowRunId: "wf-1",
    kind: "report",
    name: "result.html",
    mediaType: "text/html",
    storagePath: "runs/wf-1/result.html",
    byteSize: 42,
    metadata: {},
    createdAt: "2026-11-24T00:00:00Z",
    ...overrides,
  };
}

function runtimeWith(response: Promise<unknown>): ClientRuntime {
  return {
    request: vi.fn(() => response),
  } as unknown as ClientRuntime;
}

describe("ArtifactPreview", () => {
  afterEach(cleanup);

  it("renders HTML artifacts in a sandboxed iframe with render/source toggle", async () => {
    let resolveRead: (value: unknown) => void = () => {};
    const runtime = runtimeWith(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={artifact()} />);
    expect(screen.getByRole("status").textContent).toMatch(/loading artifact/i);
    resolveRead({
      artifact: artifact(),
      content: "<p>Dirgha report body</p>",
      directory: false,
      truncated: false,
    });
    const frame = await screen.findByTitle("Rendered preview");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain("Dirgha report body");
    // Source view swaps the frame for the raw text.
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    expect(screen.queryByTitle("Rendered preview")).toBeNull();
    expect(screen.getByText("<p>Dirgha report body</p>")).toBeTruthy();
  });

  it("shows the binary notice and no toggle for non-renderable media", async () => {
    render(
      <ArtifactPreview
        runtime={runtimeWith(
          Promise.resolve({
            artifact: artifact({ mediaType: "application/octet-stream" }),
            content: null,
            directory: false,
            truncated: false,
          }),
        )}
        artifact={artifact({ mediaType: "application/octet-stream" })}
      />,
    );
    await screen.findByText(
      /Binary artifacts are recorded but not rendered as text/,
    );
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("reports read failures in the error state", async () => {
    render(
      <ArtifactPreview
        runtime={runtimeWith(Promise.reject(new Error("keystore locked")))}
        artifact={artifact()}
      />,
    );
    await screen.findByText("keystore locked");
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("downloads the content under the artifact name", async () => {
    const click = vi.fn();
    const createObjectURL = vi.fn(() => "blob:preview");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const originalCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const element = originalCreate(tag);
      if (tag === "a") {
        element.click = click;
      }
      return element;
    }) as typeof document.createElement);
    try {
      render(
        <ArtifactPreview
          runtime={runtimeWith(
            Promise.resolve({
              artifact: artifact({ mediaType: "text/plain" }),
              content: "logged output",
              directory: false,
              truncated: false,
            }),
          )}
          artifact={artifact({ mediaType: "text/plain" })}
        />,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Download" }));
      expect(click).toHaveBeenCalled();
      await waitFor(() => {
        expect(click.mock.calls.length).toBeGreaterThan(0);
      });
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});

describe("isRenderableArtifact", () => {
  it("accepts html, svg and image media, rejects text and binaries", () => {
    expect(isRenderableArtifact(artifact())).toBe(true);
    expect(
      isRenderableArtifact(artifact({ mediaType: "image/svg+xml" })),
    ).toBe(true);
    expect(isRenderableArtifact(artifact({ mediaType: "image/png" }))).toBe(
      true,
    );
    expect(isRenderableArtifact(artifact({ mediaType: "text/plain" }))).toBe(
      false,
    );
  });
});
