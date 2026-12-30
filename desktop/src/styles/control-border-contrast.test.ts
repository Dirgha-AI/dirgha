/**
 * Licensed under the Apache License, Version 2.0.
 * The operable-control token is intentionally gated separately from dividers.
 */
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface SemanticPalette {
  background: string;
  colorScheme: string;
  border: { emphasis: string };
  surface: Record<string, string>;
}

function luminance(hex: string): number {
  const channels = [0, 2, 4].map((offset) => {
    const channel = parseInt(hex.slice(1 + offset, 3 + offset), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("operable control border contrast", () => {
  it("meets 3:1 against every opaque palette surface", async () => {
    // import.meta.url can be a browser URL in jsdom; resolve the source tree.
    const local = resolve(process.cwd(), "design/tokens.json");
    const fromDesktop = resolve(process.cwd(), "../design/tokens.json");
    const filename = existsSync(local) ? local : fromDesktop;
    const document = JSON.parse(await readFile(filename, "utf8")) as {
      semantic: { color: Record<string, SemanticPalette> };
    };
    const failures: string[] = [];
    const measurements: Array<{ palette: string; minimum: number }> = [];
    for (const [palette, semantic] of Object.entries(document.semantic.color)) {
      const surfaces = [
        ["background", semantic.background],
        ...Object.entries(semantic.surface),
      ].filter(([, hex]) => /^#[0-9a-f]{6}$/i.test(hex));
      for (const [surface, background] of surfaces) {
        const ratio = contrast(semantic.border.emphasis, background);
        if (ratio < 3) {
          failures.push(`${palette}/${surface}: ${ratio.toFixed(2)}:1 (${semantic.border.emphasis} on ${background})`);
        }
      }
      measurements.push({
        palette,
        minimum: Math.min(...surfaces.map(([, hex]) => contrast(semantic.border.emphasis, hex))),
      });
    }
    expect(failures).toEqual([]);
    // A current-token gate, not a claim every decorative divider changed.
    expect(measurements).toHaveLength(Object.keys(document.semantic.color).length);
  });

  it("uses the emphasis token for the owned operable-control boundaries", async () => {
    const fromRoot = resolve(process.cwd(), "desktop/src");
    const sourceRoot = existsSync(fromRoot) ? fromRoot : resolve(process.cwd(), "src");
    const controls = [
      ["features/navigation/DesktopSidebar.module.css", ".newThread"],
      ["features/scope/ScopeSelector.module.css", ".trigger"],
      ["features/evidence/EvidencePage.module.css", ".filePicker"],
      ["features/extensions/manager/ExtensionsManagerPage.module.css", ".rowActions button"],
      ["features/extensions/manager/ExtensionsManagerPage.module.css", ".toggleTrack"],
      ["features/extensions/manager/ExtensionsManagerPage.module.css", ".fileField input"],
      ["features/extensions/manager/ExtensionsManagerPage.module.css", ".manifestField textarea"],
      ["features/extensions/manager/ExtensionPermissionPrompt.module.css", ".actions button"],
      ["features/extensions/marketplace/MarketplacePanel.module.css", ".entry"],
      ["features/settings/SettingsDialog.module.css", ".scope select"],
      ["features/settings/SettingsDialog.module.css", ".documentAction"],
      ["features/enterprise/EnterpriseSurfaces.module.css", ".tabs button[data-active=\"true\"]"],
      ["features/enterprise/EnterpriseSurfaces.module.css", ".secondaryButton"],
      ["features/enterprise/EnterpriseSurfaces.module.css", ".search input"],
    ] as const;
    for (const [file, selector] of controls) {
      const css = await readFile(resolve(sourceRoot, file), "utf8");
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rule = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
      expect(rule, `${file} ${selector} must have a base rule`).not.toBeNull();
      expect(
        rule?.[1],
        `${file} ${selector} must consume --border-emphasis`,
      ).toMatch(/border(?:-color)?\s*:[^;]*var\(--border-emphasis\)/);
      // Base-token compliance is insufficient if hover/focus/active silently
      // restore the lower-contrast decorative tokens. Match owned variants,
      // including the existing disabled- and active-state selectors.
      const variants = css.matchAll(new RegExp(
        `(?:^|\\n)${escaped}(?::hover(?::not\\(:disabled\\))?|:focus(?::visible)?|:active)\\s*\\{([^}]*)\\}`,
        "g",
      ));
      for (const variant of variants) {
        expect(
          variant[1],
          `${file} ${selector} interactive state must not revert to a decorative border`,
        ).not.toMatch(/border(?:-color)?\s*:[^;}]*var\(--border-(?:subtle|strong)\)/);
      }
    }
  });

  it("keeps composite selector hover and active borders above the same floor", async () => {
    const fromRoot = resolve(process.cwd(), "desktop/src");
    const sourceRoot = existsSync(fromRoot) ? fromRoot : resolve(process.cwd(), "src");
    const states = [
      ["features/scope/ScopeSelector.module.css", ".trigger:hover"],
      ["features/extensions/marketplace/MarketplacePanel.module.css", ".entry:hover"],
      ["features/settings/SettingsDialog.module.css", ".documentAction:hover:not(:disabled)"],
      ["features/settings/SettingsDialog.module.css", ".resultOption:hover"],
      ["features/settings/SettingsDialog.module.css", '.resultOption[data-active="true"]'],
    ] as const;
    for (const [file, selector] of states) {
      const css = await readFile(resolve(sourceRoot, file), "utf8");
      // Selector lists must be parsed as a header, not treated as one selector
      // immediately followed by a declaration block.
      const variant = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((match) =>
        match[1]?.split(",").map((header) => header.trim()).includes(selector),
      );
      expect(variant?.[2], `${file} ${selector}`)
        .toMatch(/border(?:-color)?\s*:[^;]*var\(--border-emphasis\)/);
    }
  });
});
