import { describe, expect, it } from "vitest";

import type { Artifact } from "../../generated/app-server";
import {
  ARTIFACT_HTML_SANDBOX,
  ARTIFACT_PREVIEW_MAX_CHARS,
  boundPreview,
  classifyArtifact,
  extensionForMediaType,
  groupArtifactsByTurn,
  isBinaryMedia,
  mergeArtifacts,
  planArtifactDownload,
  sanitizeArtifactFilename,
  shortenId,
} from "./artifactMedia";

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

describe("classifyArtifact", () => {
  it.each([
    ["text/html", "report.html", "html"],
    ["application/xhtml+xml", "report.xhtml", "html"],
    ["text/markdown", "notes.md", "markdown"],
    ["text/plain", "notes.md", "markdown"],
    ["image/png", "shot.png", "image"],
    ["image/svg+xml", "logo.svg", "image"],
    ["application/pdf", "brief.pdf", "pdf"],
    ["video/mp4", "clip.mp4", "video"],
    ["text/plain", "log.txt", "text"],
    ["application/json", "result.json", "text"],
    ["application/octet-stream", "payload.bin", "unknown"],
    ["", "mystery", "unknown"],
  ])("classifies %s (%s) as %s", (mediaType, name, kind) => {
    expect(classifyArtifact(mediaType, name)).toBe(kind);
  });

  it("ignores media type parameters and casing", () => {
    expect(classifyArtifact("Text/HTML; charset=utf-8")).toBe("html");
  });
});

describe("ARTIFACT_HTML_SANDBOX", () => {
  it("grants scripts but never same-origin or navigation powers", () => {
    const flags = ARTIFACT_HTML_SANDBOX.split(/\s+/);
    expect(flags).toContain("allow-scripts");
    for (const forbidden of [
      "allow-same-origin",
      "allow-top-navigation",
      "allow-top-navigation-by-user-activation",
      "allow-popups",
      "allow-modals",
      "allow-forms",
      "allow-downloads",
      "allow-pointer-lock",
    ]) {
      expect(flags).not.toContain(forbidden);
    }
    // The dangerous pair: a frame with both can remove its own sandbox.
    expect(
      flags.includes("allow-scripts") && flags.includes("allow-same-origin"),
    ).toBe(false);
  });
});

describe("sanitizeArtifactFilename", () => {
  it.each([
    ["../../etc/passwd", "text/plain", "passwd.txt"],
    ["..\\..\\windows\\evil.html", "text/html", "evil.html"],
    ["/absolute/report.md", "text/markdown", "report.md"],
    ["...", "text/plain", "artifact.txt"],
    ["CON", "text/plain", "_CON.txt"],
    ["bad\u0000name\u001f.png", "image/png", "badname.png"],
    ['quote"pipe|star*.json', "application/json", "quote_pipe_star_.json"],
  ])("sanitizes %j to %j", (name, mediaType, expected) => {
    expect(sanitizeArtifactFilename(name, mediaType)).toBe(expected);
  });

  it("never leaves a path separator or parent segment", () => {
    const safe = sanitizeArtifactFilename("../../../../root/.ssh/id_rsa", "text/plain");
    expect(safe).not.toContain("/");
    expect(safe).not.toContain("\\");
    expect(safe).not.toContain("..");
  });

  it("adds an extension from the media type and bounds the length", () => {
    expect(sanitizeArtifactFilename("no-extension", "image/png")).toBe(
      "no-extension.png",
    );
    const long = sanitizeArtifactFilename(`${"a".repeat(300)}.md`, "text/markdown");
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long.endsWith(".md")).toBe(true);
  });

  it("falls back for an empty name", () => {
    expect(sanitizeArtifactFilename("", "application/pdf")).toBe("artifact.pdf");
    expect(sanitizeArtifactFilename("", "application/octet-stream")).toBe(
      "artifact.bin",
    );
  });
});

describe("extensionForMediaType", () => {
  it("maps common types and degrades honestly", () => {
    expect(extensionForMediaType("text/markdown")).toBe(".md");
    expect(extensionForMediaType("video/mp4")).toBe(".mp4");
    expect(extensionForMediaType("image/jxl")).toBe(".jxl");
    expect(extensionForMediaType("application/x-custom")).toBe(".bin");
  });
});

describe("planArtifactDownload", () => {
  it("keeps binary media as a data URL with the artifact MIME", () => {
    const plan = planArtifactDownload(
      artifact({ name: "../../shot.png", mediaType: "image/png" }),
      "aGVsbG8=",
    );
    expect(plan).toEqual({
      kind: "data",
      filename: "shot.png",
      mimeType: "image/png",
      href: "data:image/png;base64,aGVsbG8=",
    });
  });

  it("wraps text media in a typed Blob plan", () => {
    const plan = planArtifactDownload(
      artifact({ name: "notes.md", mediaType: "text/markdown" }),
      "# hi",
    );
    expect(plan).toMatchObject({
      kind: "blob",
      filename: "notes.md",
      mimeType: "text/markdown",
      content: "# hi",
    });
  });

  it("treats PDF and video as base64 data and SVG as text", () => {
    expect(
      planArtifactDownload(artifact({ mediaType: "application/pdf" }), "JVBERi0=")
        .kind,
    ).toBe("data");
    expect(
      planArtifactDownload(artifact({ mediaType: "video/mp4" }), "AAAA").kind,
    ).toBe("data");
    expect(
      planArtifactDownload(artifact({ mediaType: "image/svg+xml" }), "<svg/>")
        .kind,
    ).toBe("blob");
    expect(isBinaryMedia("application/pdf")).toBe(true);
    expect(isBinaryMedia("image/svg+xml")).toBe(false);
  });
});

describe("boundPreview", () => {
  it("keeps short content whole", () => {
    expect(boundPreview("short")).toEqual({
      text: "short",
      truncated: false,
      omitted: 0,
    });
    expect(boundPreview(null)).toEqual({
      text: null,
      truncated: false,
      omitted: 0,
    });
  });

  it("caps huge content and reports how much was omitted", () => {
    const huge = "x".repeat(ARTIFACT_PREVIEW_MAX_CHARS + 4096);
    const bounded = boundPreview(huge);
    expect(bounded.text).toHaveLength(ARTIFACT_PREVIEW_MAX_CHARS);
    expect(bounded.truncated).toBe(true);
    expect(bounded.omitted).toBe(4096);
  });
});

describe("groupArtifactsByTurn", () => {
  it("groups by turn, newest group and newest artifact first", () => {
    const groups = groupArtifactsByTurn([
      artifact({ id: "old-1", turnId: "turn-1", createdAt: "2026-11-24T00:00:00Z" }),
      artifact({ id: "new-2", turnId: "turn-2", createdAt: "2026-11-25T00:00:00Z" }),
      artifact({ id: "new-1", turnId: "turn-2", createdAt: "2026-11-25T01:00:00Z" }),
      artifact({ id: "old-2", turnId: "turn-1", createdAt: "2026-11-24T02:00:00Z" }),
    ]);
    expect(groups.map((group) => group.key)).toEqual(["turn:turn-2", "turn:turn-1"]);
    expect(groups[0]?.artifacts.map((item) => item.id)).toEqual(["new-1", "new-2"]);
    expect(groups[1]?.artifacts.map((item) => item.id)).toEqual(["old-2", "old-1"]);
  });

  it("falls back to the workflow run, then to one unassigned group", () => {
    const groups = groupArtifactsByTurn([
      artifact({ id: "a", turnId: null, workflowRunId: "wf-9" }),
      artifact({ id: "b", turnId: null, workflowRunId: "wf-9" }),
      artifact({ id: "c", turnId: null, workflowRunId: null }),
    ]);
    expect(groups.map((group) => group.key).sort()).toEqual([
      "unassigned",
      "workflow:wf-9",
    ]);
  });
});

describe("mergeArtifacts", () => {
  it("unions by id with incoming records winning", () => {
    const merged = mergeArtifacts(
      [artifact({ id: "a", name: "old" }), artifact({ id: "b" })],
      [artifact({ id: "a", name: "fresh" }), artifact({ id: "c" })],
    );
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(merged[0]?.name).toBe("fresh");
  });
});

describe("shortenId", () => {
  it("keeps short ids and clips long ones", () => {
    expect(shortenId("turn-1")).toBe("turn-1");
    expect(shortenId("turn-0123456789")).toBe("turn-012");
  });
});
