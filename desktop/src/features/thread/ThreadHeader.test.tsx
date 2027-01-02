/**
 * The header's Review button is the trigger for the review panel, the same
 * command the inspector itself listens for. Its `aria-keyshortcuts` must come
 * from the live `view.toggle-inspector` binding, so a remap in Settings moves
 * the announced chord with the dispatcher instead of leaving a stale key.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { setKeybinding } from "../../app/settings/keybindings";
import type { Project, Thread } from "../../generated/app-server";
import type { SidecarStatus } from "../../rpc/contracts";
import { ThreadHeader } from "./ThreadHeader";

initI18n();

const project: Project = {
  id: "proj-1",
  canonicalPath: "/workspace/demo",
  displayName: "Demo",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-19T00:00:00Z",
  updatedAt: "2026-12-19T00:00:00Z",
  lastOpenedAt: "2026-12-19T00:00:00Z",
};

const thread: Thread = {
  id: "thread-1",
  projectId: "proj-1",
  parentThreadId: null,
  title: "Demo task",
  mode: "code",
  status: "idle",
  model: null,
  connectionId: null,
  reasoningEffort: null,
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: "/workspace/demo",
  worktreePath: null,
  createdAt: "2026-12-19T00:00:00Z",
  updatedAt: "2026-12-19T00:00:00Z",
  archivedAt: null,
};

const readyRuntime: SidecarStatus = {
  phase: "ready",
  message: null,
  launchSource: "test",
  serverInfo: null,
};

function renderHeader() {
  return render(
    <ThreadHeader
      project={project}
      thread={thread}
      runtime={readyRuntime}
      busy={false}
      inspectorOpen={false}
      hasActiveWork={false}
      onTrustProject={vi.fn()}
      onForkThread={vi.fn()}
      onCreatePaperThread={vi.fn()}
      onToggleInspector={vi.fn()}
      onHandoff={vi.fn()}
    />,
  );
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("ThreadHeader", () => {
  it("exposes the real review-panel binding via aria-keyshortcuts", () => {
    renderHeader();

    expect(
      screen
        .getByRole("button", { name: /Review/ })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+Shift+B");
    // Handoff has no keybinding command, so it invents none.
    expect(
      screen
        .getByRole("button", { name: /Handoff/ })
        .getAttribute("aria-keyshortcuts"),
    ).toBeNull();
  });

  it("reflects a remapped review-panel chord in aria-keyshortcuts", () => {
    expect(
      setKeybinding("view.toggle-inspector", "Mod+Alt+R"),
    ).toMatchObject({ ok: true });
    renderHeader();

    expect(
      screen
        .getByRole("button", { name: /Review/ })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+Alt+R");
  });

  it("offers an Export transcript button wired to the download handler", () => {
    const onExportTranscript = vi.fn();
    render(
      <ThreadHeader
        project={project}
        thread={thread}
        runtime={readyRuntime}
        busy={false}
        inspectorOpen={false}
        hasActiveWork={false}
        onTrustProject={vi.fn()}
        onForkThread={vi.fn()}
        onCreatePaperThread={vi.fn()}
        onToggleInspector={vi.fn()}
        onHandoff={vi.fn()}
        onExportTranscript={onExportTranscript}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Export/ }));
    expect(onExportTranscript).toHaveBeenCalledTimes(1);
  });
});
