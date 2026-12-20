import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { ReleaseManifest } from "./releaseManifest";
import type { ReleaseEntry } from "./updateChannel";
import { checkForUpdateFromManifest } from "./updateChannel";
import { ReleaseNotes } from "./releaseNotesSurface";
import { isSafeReleaseNotesUrl, releaseNotesView } from "./releaseNotes";

afterEach(() => {
  cleanup();
  delete (window as unknown as { __releaseNotesInjected?: boolean })
    .__releaseNotesInjected;
});

const NOTES_URL = "https://dirgha.ai/releases/desktop-v1.3.0";

function manifest(overrides: Partial<ReleaseManifest> = {}): ReleaseManifest {
  return {
    schemaVersion: 1,
    version: "1.3.0",
    channel: "stable",
    minSupportedVersion: "1.0.0",
    notesUrl: NOTES_URL,
    platforms: {
      "linux-x64": {
        url: "https://downloads.dirgha.ai/1.3.0/Dirgha_1.3.0_amd64.AppImage",
        sha256: "b".repeat(64),
        size: 4_096,
        signature: "c2lnbmF0dXJlLXRlc3QtMTIzNDU2Nzg5MA==",
      },
    },
    ...overrides,
  };
}

function release(overrides: Partial<ReleaseEntry> = {}): ReleaseEntry {
  return {
    version: "1.3.0",
    channel: "stable",
    rolloutPercent: 100,
    notes: null,
    ...overrides,
  };
}

describe("release notes surface", () => {
  it("renders the manifest notesUrl as a safe external link", async () => {
    const checked = await checkForUpdateFromManifest({
      currentVersion: "1.2.3",
      channel: "stable",
      installId: "install-1",
      fetchManifest: async () => ({ kind: "ok", body: manifest() }),
    });
    expect(checked.kind).toBe("available");
    if (checked.kind !== "available") return;

    render(<ReleaseNotes release={checked.release} />);
    const surface = screen.getByTestId("release-notes");
    expect(surface.textContent).toContain("What's new in 1.3.0");
    const link = screen.getByRole("link", {
      name: /Read the release notes for 1\.3\.0/i,
    });
    expect(link.getAttribute("href")).toBe(NOTES_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    // The URL is only a link, never duplicated as note body text.
    expect(surface.querySelector("p")).toBeNull();
  });

  it("renders inline notes as escaped text, never raw HTML", () => {
    const payload =
      '<img src=x onerror="window.__releaseNotesInjected=true">' +
      "<script>window.__releaseNotesInjected=true</script>" +
      "Fixed crash on startup.";
    const { container } = render(
      <ReleaseNotes release={release({ notes: payload })} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain(payload);
    expect(
      (window as unknown as { __releaseNotesInjected?: boolean })
        .__releaseNotesInjected,
    ).toBeUndefined();
  });

  it("keeps HTML in a feed body alongside the manifest link as text", () => {
    const { container } = render(
      <ReleaseNotes
        release={release({
          manifest: manifest(),
          notes: '<a href="javascript:alert(1)">click</a>',
        })}
      />,
    );
    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(NOTES_URL);
    expect(container.querySelector("p")?.textContent).toBe(
      '<a href="javascript:alert(1)">click</a>',
    );
  });

  it("refuses unsafe notes URLs and stays honest when notes are missing", () => {
    expect(isSafeReleaseNotesUrl("https://dirgha.ai/releases/1")).toBe(true);
    expect(isSafeReleaseNotesUrl("http://dirgha.ai/releases/1")).toBe(false);
    expect(isSafeReleaseNotesUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeReleaseNotesUrl("data:text/html,<h1>x</h1>")).toBe(false);
    expect(isSafeReleaseNotesUrl("https://u:p@dirgha.ai/releases/1")).toBe(false);
    expect(isSafeReleaseNotesUrl("https://dirgha.ai/releases/1#frag")).toBe(false);

    // A hand-built release bypassing the manifest validator must not become a link.
    const unsafe = release({
      manifest: manifest({ notesUrl: "javascript:alert(1)" }),
      notes: "javascript:alert(1)",
    });
    expect(releaseNotesView(unsafe)?.notesUrl).toBeNull();
    const { container } = render(<ReleaseNotes release={unsafe} />);
    expect(container.querySelector("a")).toBeNull();
    cleanup();

    render(<ReleaseNotes release={release()} />);
    expect(
      screen.getByText("No release notes are available for this version."),
    ).toBeTruthy();
    expect(releaseNotesView(null)).toBeNull();
  });

  it("prefers the verified manifest URL over a plain feed URL", () => {
    const view = releaseNotesView(
      release({
        manifest: manifest(),
        notes: "https://mirror.example/releases/1.3.0",
      }),
    );
    expect(view?.notesUrl).toBe(NOTES_URL);
    expect(view?.body).toBe("https://mirror.example/releases/1.3.0");
  });
});
