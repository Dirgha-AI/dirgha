import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useEscapeLayer } from "../../app/escapeLayer";
import { initI18n } from "../../app/i18n";
import type { Thread } from "../../generated/app-server";
import { SessionRow } from "./SessionRow";

const thread = {
  id: "thread-1",
  projectId: "project-1",
  parentThreadId: null,
  title: "Recovered task",
  mode: "code",
  status: "idle",
  model: null,
  connectionId: null,
  reasoningEffort: null,
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: "/workspace",
  worktreePath: null,
  createdAt: "2026-07-16T00:00:00Z",
  updatedAt: "2026-07-16T00:00:00Z",
  archivedAt: null,
} as Thread;

beforeEach(() => {
  initI18n();
});
afterEach(cleanup);

it("closes its menu on Escape without closing the drawer or dialog around it", () => {
  // The layer underneath, as the narrow layout's drawer registers it.
  const closeDrawer = vi.fn();
  renderHook(() => useEscapeLayer(closeDrawer, true));
  render(
    <SessionRow
      thread={thread}
      active={false}
      busy={false}
      onSelect={vi.fn()}
      onRename={vi.fn()}
      onArchive={vi.fn()}
      onDelete={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Session actions for Recovered task" }));
  expect(screen.getByRole("menu")).toBeTruthy();
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });

  expect(screen.queryByRole("menu")).toBeNull();
  expect(closeDrawer).not.toHaveBeenCalled();
});

it("keeps the visible status badge inside the row's accessible name", () => {
  render(
    <SessionRow
      thread={thread}
      active={false}
      busy={false}
      badge={{ label: "Running", tone: "running" }}
      onSelect={vi.fn()}
      onRename={vi.fn()}
      onArchive={vi.fn()}
      onDelete={vi.fn()}
    />,
  );

  // WCAG 2.5.3 (label in name): the name carries the visible title and badge
  // text instead of replacing them, so axe's label-content-name-mismatch does
  // not fire on the sidebar row.
  const row = screen.getByRole("button", {
    name: (name) =>
      name.includes("Open Session Recovered task") && name.includes("Running"),
  });
  expect(row.textContent).toContain("Recovered task");
  expect(row.textContent).toContain("Running");
  // The two texts must stay separate words in the DOM, or axe sees
  // "Recovered taskRunning" and no accessible name can contain it.
  expect(row.textContent?.replace(/\s+/g, " ")).toContain(
    "Recovered task Running",
  );
});

function readSessionRowCss(): string {
  let dir = process.cwd();
  for (;;) {
    for (const prefix of ["", "desktop/"]) {
      const candidate = resolve(
        dir,
        prefix + "src/features/navigation/SessionRow.module.css",
      );
      if (existsSync(candidate)) {
        return readFileSync(candidate, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      }
    }
    const parent = resolve(dir, "..");
    if (parent === dir) throw new Error("SessionRow.module.css not found");
    dir = parent;
  }
}

function opacityRules(css: string): Map<string, string> {
  const rules = new Map<string, string>();
  for (const [, selectorList, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const opacity = /opacity\s*:\s*([^;]+)/.exec(body)?.[1]?.trim();
    if (!opacity) continue;
    for (const selector of selectorList.split(",").map((part) => part.trim())) {
      if (!rules.has(selector)) rules.set(selector, opacity);
    }
  }
  return rules;
}

it("reveals the session action button while its row has keyboard focus", () => {
  const rules = opacityRules(readSessionRowCss());
  // Hidden until hovered, active, or focused: a focusable control left at
  // opacity 0 moves focus with no visible ring and no affordance.
  expect(rules.get(".moreButton")).toBe("0");
  expect(rules.get(".row:focus-within .moreButton")).toBe("1");
  expect(rules.get(".moreButton:focus-visible")).toBe("1");
});
