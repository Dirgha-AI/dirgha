/**
 * Width-matrix DOM checks, run three times by scripts/run-width-matrix.mjs
 * with DESKTOP_VIEWPORT_WIDTH set to 320, 768 and 1440.
 *
 * jsdom has no layout engine, so this suite cannot prove pixels. What it can
 * prove is that the responsive decisions driven by matchMedia are correct at
 * each width and that the primary controls stay in the DOM (nothing is
 * width-gated away). The PNG screenshot matrix needs a real browser or
 * Electron harness; that gap is recorded in the matrix report.
 */

import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { initI18n } from "../app/i18n";
import { FLOATING_REVIEW, NARROW_LAYOUT } from "../app/layout";
import { useMediaQuery } from "../app/useMediaQuery";
import { useNavigationDrawer } from "../app/useNavigationDrawer";
import { OnboardingChecklist } from "../features/onboarding/OnboardingChecklist";
import { OnboardingLaunchpad } from "../features/onboarding/OnboardingLaunchpad";
import type { OnboardingStorage } from "../features/onboarding/onboardingChecklist.logic";

export const MATRIX_WIDTHS = [320, 768, 1440] as const;

const activeWidth = Number(process.env.DESKTOP_VIEWPORT_WIDTH ?? 1440);

function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: 900,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      const min = /min-width:\s*(\d+)px/.exec(query);
      const matches = max
        ? width <= Number(max[1])
        : min
          ? width >= Number(min[1])
          : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

function memoryStorage(): OnboardingStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

beforeAll(() => {
  initI18n();
});

installViewport(activeWidth);

afterEach(() => {
  cleanup();
  installViewport(activeWidth);
});

describe(`desktop DOM at ${activeWidth}px`, () => {
  it("runs at a matrix width", () => {
    expect(MATRIX_WIDTHS).toContain(activeWidth);
    expect(window.innerWidth).toBe(activeWidth);
  });

  it("resolves the narrow and floating media queries for this width", () => {
    const { result } = renderHook(() => ({
      narrow: useMediaQuery(NARROW_LAYOUT),
      floating: useMediaQuery(FLOATING_REVIEW),
    }));
    expect(result.current.narrow).toBe(activeWidth <= 720);
    expect(result.current.floating).toBe(activeWidth <= 1180);
  });

  it("keeps the navigation drawer available only on narrow windows", () => {
    const { result } = renderHook(() => useNavigationDrawer("nav"));
    act(() => result.current.reveal());
    expect(result.current.narrow).toBe(activeWidth <= 720);
    expect(result.current.open).toBe(activeWidth <= 720);
  });

  it("keeps both onboarding launch paths reachable", () => {
    render(
      <OnboardingLaunchpad
        hasConfiguredModel={false}
        onOpenProject={vi.fn()}
        onConfigureModel={vi.fn()}
        onOpenControlPlane={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /Configure model/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Open project folder/ })).toBeTruthy();
  });

  it("keeps checklist progress and skip reachable", () => {
    render(<OnboardingChecklist storage={memoryStorage()} />);
    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skip for now" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /:/ })).toHaveLength(3);
  });
});
