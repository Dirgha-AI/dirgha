/**
 * Journey 4 — automations and the repo wiki at 1440px.
 *
 * Create a manual automation from the Automations destination, run it now,
 * then navigate to the Repo wiki destination and read a generated page. Both
 * surfaces use the real shell routing and the fake app-server runtime.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import { __setLocaleForTests, initI18n } from "../app/i18n";
import {
  installDomStubs,
  installViewport,
  shellProject,
  shellThread,
} from "./shellHarness";
import { FakeShellRuntime } from "./shellRuntime";

vi.setConfig({ testTimeout: 120000, hookTimeout: 180000 });

const wikiArtifact = {
  schemaVersion: 1,
  generatedBy: "dirgha-wiki",
  repo: { name: "release-repo" },
  techStack: {
    languages: ["typescript"],
    manifests: ["package.json"],
    frameworks: ["React"],
    packageManager: "npm",
  },
  modules: [
    {
      directory: "src/release",
      files: [
        {
          path: "src/release/publish.ts",
          hash: "hash-publish",
          language: "typescript",
          exports: ["publishRelease"],
          imports: ["./notes"],
        },
      ],
    },
  ],
  architecture: {
    entryPoints: ["src/release/publish.ts"],
    externalDependencies: ["react"],
    summary: "Release pipeline modules.",
    dependencyEdges: [],
  },
  files: { "src/release/publish.ts": "hash-publish" },
};

beforeAll(async () => {
  installDomStubs();
  initI18n();
  // Warm the shell's real lazy route so the navigation assertion measures the
  // destination, not a cold module transform.
  await import("../features/management/ManagementWorkspace");
});

beforeEach(() => {
  __setLocaleForTests("en");
  installViewport(1440);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  installViewport(1440);
});

describe("desktop feature journeys — automations and wiki", () => {
  it("creates and runs an automation, then reads a wiki page", async () => {
    const runtime = new FakeShellRuntime({
      projects: [shellProject()],
      threads: [shellThread({ id: "thread-release", title: "Release notes" })],
      files: { ".dirgha/wiki/wiki.json": JSON.stringify(wikiArtifact) },
    });

    render(<App runtime={runtime} />);
    await screen.findByRole("heading", { name: "Release notes" }, { timeout: 20_000 });

    // Create a manual automation from the Automations destination.
    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    await screen.findByRole("heading", { name: "Automations" }, { timeout: 20_000 });
    await screen.findByText(
      "No automations exist for this project.",
      {},
      { timeout: 30_000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Nightly release audit" },
    });
    fireEvent.change(screen.getByLabelText("Goal prompt"), {
      target: { value: "Audit the release checklist." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save automation" }));

    expect(
      await screen.findByRole(
        "heading",
        { name: "Nightly release audit" },
        { timeout: 30_000 },
      ),
    ).toBeTruthy();
    const createRequest = runtime.requests.find(
      (request) => request.method === "automation/create",
    );
    expect(createRequest?.params).toMatchObject({
      projectId: "project-1",
      name: "Nightly release audit",
      prompt: "Audit the release checklist.",
      scheduleKind: "manual",
    });

    // Run it now and see the queued run reflected on the card.
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(
      () => expect(runtime.requestCount("automation/run")).toBe(1),
      { timeout: 30_000 },
    );
    expect(
      await screen.findByText("Latest run: queued", {}, { timeout: 30_000 }),
    ).toBeTruthy();
    const article = screen
      .getByRole("heading", { name: "Nightly release audit" })
      .closest("article");
    expect(article).not.toBeNull();
    expect(within(article as HTMLElement).getByText("Run now")).toBeTruthy();

    // Open the repo wiki and read the module page.
    fireEvent.click(screen.getByRole("button", { name: "Repo wiki" }));
    expect(
      await screen.findByRole("heading", { name: /Repo wiki/ }, { timeout: 20_000 }),
    ).toBeTruthy();
    expect(
      await screen.findByText("Release pipeline modules.", {}, { timeout: 30_000 }),
    ).toBeTruthy();
    expect(screen.getByText("3 pages")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "src/release" }));
    const page = await screen.findByRole("article", {}, { timeout: 30_000 });
    expect(page.getAttribute("aria-label")).toBe("src/release");
    expect(
      await within(page).findByRole(
        "heading",
        { name: "src/release/publish.ts" },
        { timeout: 30_000 },
      ),
    ).toBeTruthy();
    expect(within(page).getByText(/Exports: publishRelease/)).toBeTruthy();
    expect(runtime.requests.some((request) => request.method === "file/read")).toBe(
      true,
    );
  });
});
