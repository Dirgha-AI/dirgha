import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Artifact } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  ARTIFACT_PREVIEW_MAX_BYTES,
  classifyArtifact,
  officeFormat,
} from "./artifactMedia";
import { ArtifactPreview } from "./ArtifactPreview";

initI18n();
__setLocaleForTests("en");

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function artifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    threadId: "thread-1",
    turnId: "turn-1",
    workflowRunId: "wf-1",
    kind: "report",
    name: "brief.docx",
    mediaType: DOCX,
    storagePath: "runs/wf-1/brief.docx",
    byteSize: 2048,
    metadata: {},
    createdAt: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

function runtimeWith(target: Artifact, content: string): ClientRuntime {
  const request = vi.fn(async () => ({
    artifact: target,
    content,
    directory: false,
    truncated: false,
    nextOffset: null,
  }));
  return { request } as unknown as ClientRuntime;
}

afterEach(cleanup);

describe("office artifact formats", () => {
  it("classifies Word, Excel and PowerPoint media and extensions", () => {
    expect(classifyArtifact(DOCX, "brief.docx")).toBe("office");
    expect(
      classifyArtifact(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "budget.xlsx",
      ),
    ).toBe("office");
    expect(classifyArtifact("application/octet-stream", "deck.pptx")).toBe(
      "office",
    );
    expect(officeFormat(DOCX, "brief.docx")).toBe("Word document");
    expect(officeFormat("application/octet-stream", "budget.xlsx")).toBe(
      "Office document",
    );
    expect(officeFormat("image/png", "shot.png")).toBeNull();
  });

  it("shows an honest fallback card for an office document", async () => {
    const target = artifact();
    render(
      <ArtifactPreview
        runtime={runtimeWith(target, "UEsDBBQ=")}
        artifact={target}
      />,
    );
    const notice = await screen.findByText(/cannot be previewed here/);
    expect(notice.textContent).toContain("Word document");
    expect(notice.textContent).toContain("Download");
  });

  it("caps previews at 25 MB and offers the download instead", async () => {
    const target = artifact({
      name: "clip.mp4",
      mediaType: "video/mp4",
      byteSize: ARTIFACT_PREVIEW_MAX_BYTES + 1,
    });
    const { container } = render(
      <ArtifactPreview runtime={runtimeWith(target, "AAAA")} artifact={target} />,
    );
    expect(
      await screen.findByText(/larger than the 25 MB preview cap/),
    ).toBeTruthy();
    expect(container.querySelector("video")).toBeNull();
  });
});
