import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Artifact } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ARTIFACT_PREVIEW_MAX_CHARS } from "./artifactMedia";
import { ArtifactPreview } from "./ArtifactPreview";

initI18n();
__setLocaleForTests("en");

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

function runtimeWith(response: unknown): {
  request: ReturnType<typeof vi.fn>;
  runtime: ClientRuntime;
} {
  const request = vi.fn(async () => response);
  return { request, runtime: { request } as unknown as ClientRuntime };
}

const RECEIPT = {
  sha256: "a".repeat(64),
  artifactId: "art-1",
  threadId: "thread-1",
  version: 1,
  name: "result.html",
  mediaType: "text/html",
  byteSize: 42,
  storagePath: "runs/wf-1/result.html",
  recordedAt: "2026-12-31T00:00:00Z",
};

function readResult(overrides: Record<string, unknown> = {}) {
  return {
    artifact: artifact(),
    content: "<p>Dirgha report body</p>",
    directory: false,
    truncated: false,
    nextOffset: null,
    receipt: RECEIPT,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ArtifactPreview renderers", () => {
  it("renders markdown artifacts as markdown", async () => {
    const target = artifact({ name: "notes.md", mediaType: "text/markdown" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "# Result\n\n- verified" }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    expect(
      await screen.findByRole(
        "heading",
        { name: "Result" },
        { timeout: 15000 },
      ),
    ).toBeTruthy();
    expect(screen.queryByTitle("Rendered preview")).toBeNull();
  });

  it("renders image artifacts as an image with a data URL", async () => {
    const target = artifact({ name: "shot.png", mediaType: "image/png" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "aGVsbG8=" }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    const image = await screen.findByRole("img", { name: "shot.png" });
    expect(image.getAttribute("src")).toBe("data:image/png;base64,aGVsbG8=");
  });

  it("renders SVG text as an image, never as executable markup", async () => {
    const target = artifact({ name: "logo.svg", mediaType: "image/svg+xml" });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: svg }),
    );
    const { container } = render(
      <ArtifactPreview runtime={runtime} artifact={target} />,
    );
    const image = await screen.findByRole("img", { name: "logo.svg" });
    expect(image.getAttribute("src")).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    );
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("renders PDF artifacts with an embed and an honest fallback link", async () => {
    const target = artifact({ name: "brief.pdf", mediaType: "application/pdf" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "JVBERi0=" }),
    );
    const { container } = render(
      <ArtifactPreview runtime={runtime} artifact={target} />,
    );
    await screen.findByText(/If the PDF does not display/);
    const embed = container.querySelector("embed");
    expect(embed?.getAttribute("type")).toBe("application/pdf");
    expect(embed?.getAttribute("src")).toBe(
      "data:application/pdf;base64,JVBERi0=",
    );
    const link = screen.getByRole("link", { name: "brief.pdf" });
    expect(link.getAttribute("download")).toBe("brief.pdf");
  });

  it("renders video artifacts as a video element with a typed source", async () => {
    const target = artifact({ name: "clip.mp4", mediaType: "video/mp4" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "AAAA" }),
    );
    const { container } = render(
      <ArtifactPreview runtime={runtime} artifact={target} />,
    );
    await waitFor(() => expect(container.querySelector("video")).toBeTruthy());
    const source = container.querySelector("video source");
    expect(source?.getAttribute("type")).toBe("video/mp4");
    expect(source?.getAttribute("src")).toBe("data:video/mp4;base64,AAAA");
  });

  it("renders HTML artifacts in a sandboxed iframe with render/source toggle", async () => {
    const { runtime } = runtimeWith(readResult());
    render(<ArtifactPreview runtime={runtime} artifact={artifact()} />);
    expect(screen.getByRole("status").textContent).toMatch(/loading artifact/i);
    const frame = await screen.findByTitle("Rendered preview");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain("Dirgha report body");
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    expect(screen.queryByTitle("Rendered preview")).toBeNull();
    expect(screen.getByText("<p>Dirgha report body</p>")).toBeTruthy();
  });

  it("renders plain text as source without a toggle", async () => {
    const target = artifact({ name: "log.txt", mediaType: "text/plain" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "line one\nline two" }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    await screen.findByText(/line one/);
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("keeps markdown-like plain text verbatim in the source view", async () => {
    const target = artifact({ name: "notes.txt", mediaType: "text/plain" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "# Notes" }),
    );
    const { container } = render(
      <ArtifactPreview runtime={runtime} artifact={target} />,
    );
    expect(await screen.findByText("# Notes")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Notes" })).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(
      container.querySelector('[data-media-kind="text"]'),
    ).toBeTruthy();
  });

  it("lets markdown artifacts switch to their raw source view", async () => {
    const target = artifact({ name: "notes.md", mediaType: "text/markdown" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "# Notes" }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    await screen.findByRole("heading", { name: "Notes" });
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    expect(screen.getByText("# Notes")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Notes" })).toBeNull();
  });

  it("shows an honest fallback for unknown media with text content", async () => {
    const target = artifact({
      name: "payload.bin",
      mediaType: "application/octet-stream",
    });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: "opaque bytes" }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    await screen.findByText(
      /No preview for application\/octet-stream; showing its text content/,
    );
    expect(screen.getByText("opaque bytes")).toBeTruthy();
  });

  it("names the media type when an unknown artifact has no text content", async () => {
    const target = artifact({
      name: "payload.bin",
      mediaType: "application/octet-stream",
    });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: null }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    const notice = await screen.findByText(
      /No preview for application\/octet-stream/,
    );
    expect(notice.textContent).toMatch(/copy its path/i);
  });

  it("keeps the binary notice for non-renderable media", async () => {
    const target = artifact({ name: "shot.png", mediaType: "image/png" });
    const { runtime } = runtimeWith(
      readResult({ artifact: target, content: null }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    await screen.findByText(
      /Binary artifacts are recorded but not rendered as text/,
    );
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("explains a directory artifact instead of guessing", async () => {
    const { runtime } = runtimeWith(readResult({ directory: true }));
    render(<ArtifactPreview runtime={runtime} artifact={artifact()} />);
    await screen.findByText(/generated code directory/);
  });

  it("reports read failures in the error state", async () => {
    const { runtime } = runtimeWith(Promise.reject(new Error("keystore locked")));
    render(<ArtifactPreview runtime={runtime} artifact={artifact()} />);
    await screen.findByText("keystore locked");
    expect(screen.queryByRole("tab")).toBeNull();
  });
});

describe("ArtifactPreview security", () => {
  it("keeps generated HTML away from the host's node bridge", async () => {
    const require = vi.fn();
    (window as unknown as { require: typeof require }).require = require;
    try {
      const html =
        '<script>window.parent.require("fs")</script><p>report</p>';
      const { runtime } = runtimeWith(readResult({ content: html }));
      const { container } = render(
        <ArtifactPreview runtime={runtime} artifact={artifact()} />,
      );
      const frame = await screen.findByTitle("Rendered preview");
      const flags = (frame.getAttribute("sandbox") ?? "").split(/\s+/);
      expect(flags).toContain("allow-scripts");
      expect(flags).not.toContain("allow-same-origin");
      expect(flags).not.toContain("allow-top-navigation");
      expect(frame.hasAttribute("nodeintegration")).toBe(false);
      expect(frame.getAttribute("srcdoc")).toContain("window.parent.require");
      // The artifact body only lives inside the frame, never in the app
      // document, and the bridge was never touched.
      expect(container.querySelector("script")).toBeNull();
      expect(require).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, "require");
    }
  });

  it("bounds a huge artifact and stops paging at the limit", async () => {
    const huge = "x".repeat(ARTIFACT_PREVIEW_MAX_CHARS + 500);
    const target = artifact({ name: "huge.log", mediaType: "text/plain" });
    const { request, runtime } = runtimeWith(
      readResult({
        artifact: target,
        content: huge,
        truncated: true,
        nextOffset: 1,
      }),
    );
    render(<ArtifactPreview runtime={runtime} artifact={target} />);
    await screen.findByText(/Preview truncated at 128 KiB/);
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toHaveLength(ARTIFACT_PREVIEW_MAX_CHARS);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("sanitizes a traversal filename before downloading", async () => {
    let downloadName = "";
    const click = vi.fn();
    const createObjectURL = vi.fn(() => "blob:preview");
    const revokeObjectURL = vi.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    const originalCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const element = originalCreate(tag);
      if (tag === "a") {
        (element as HTMLAnchorElement).click = () => {
          downloadName = (element as HTMLAnchorElement).download;
          click();
        };
      }
      return element;
    }) as typeof document.createElement);
    try {
      const target = artifact({
        name: "../../etc/passwd.html",
        mediaType: "text/html",
      });
      const { runtime } = runtimeWith(readResult({ artifact: target }));
      render(<ArtifactPreview runtime={runtime} artifact={target} />);
      fireEvent.click(await screen.findByRole("button", { name: "Download" }));
      expect(click).toHaveBeenCalled();
      expect(downloadName).toBe("passwd.html");
      expect(downloadName).not.toContain("..");
      expect(downloadName).not.toContain("/");
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: originalRevokeObjectURL,
      });
    }
  });

  it("copies the artifact path", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { runtime } = runtimeWith(readResult());
    render(<ArtifactPreview runtime={runtime} artifact={artifact()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy path" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("runs/wf-1/result.html"),
    );
    expect(
      await screen.findByRole("button", { name: "Path copied" }),
    ).toBeTruthy();
  });

  it("shows the sha256 read receipt with its provenance", async () => {
    const { runtime } = runtimeWith(readResult());
    render(<ArtifactPreview runtime={runtime} artifact={artifact()} />);
    const receipt = await screen.findByTestId("artifact-receipt");
    expect(receipt.textContent).toContain("a".repeat(64));
    expect(receipt.textContent).toContain("v1");
    expect(receipt.textContent).toContain("thread-1");
    expect(receipt.textContent).toContain("result.html");
    expect(receipt.textContent).toContain("2026-12-31T00:00:00Z");
  });
});
