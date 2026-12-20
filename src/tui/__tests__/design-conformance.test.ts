import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const tokens = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../design/tokens.json", import.meta.url)), "utf8"),
);
const desktopCss = readFileSync(
  fileURLToPath(new URL("../../../desktop/src/styles/generated-tokens.css", import.meta.url)),
  "utf8",
);

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe("Dirgha Design token source of truth", () => {
  it("carries the shared semantic token set", () => {
    expect(tokens.version).toBe("1.1.0");
    for (const section of ["typography", "spacing", "radius", "motion", "focus", "layout"]) {
      expect(tokens[section], section).toBeTruthy();
    }
    expect(Object.keys(tokens.semantic.color)).toEqual(
      expect.arrayContaining(["light", "dark"]),
    );
    for (const name of ["light", "dark"]) {
      const palette = tokens.semantic.color[name];
      expect(palette.surface.shell).toMatch(/^#[0-9a-f]{6}$/i);
      expect(palette.text.primary).toMatch(/^#[0-9a-f]{6}$/i);
      for (const status of ["signal", "success", "attention", "danger"]) {
        expect(palette.status[status], `${name}.${status}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
      expect(palette.focus.ring).toMatch(/^#[0-9a-f]{6}$/i);
      expect(palette.elevation.menu).toContain("rgb");
    }
    expect(tokens.cli["mono-dark"].background.primary).toBe("#191612");
    expect(tokens.cli["mono-light"].background.primary).toBe("#f4efe4");
  });

  it("keeps generated CLI and desktop outputs in sync with tokens.json", () => {
    const script = fileURLToPath(
      new URL("../../../scripts/build-design-tokens.mjs", import.meta.url),
    );
    expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" })).not.toThrow();
  });

  it("passes the design conformance gate (tokens, contrast, source scan)", () => {
    const script = fileURLToPath(
      new URL("../../../scripts/design-conformance.mjs", import.meta.url),
    );
    const output = execFileSync(process.execPath, [script, "--check"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(output).toContain("design conformance ok");
  });

  it("emits every shared token category as desktop CSS custom properties", () => {
    const light = tokens.semantic.color.light;
    const dark = tokens.semantic.color.dark;
    expect(desktopCss).toContain(`--surface-shell: ${light.surface.shell};`);
    expect(desktopCss).toContain(`--text-primary: ${dark.text.primary};`);
    expect(desktopCss).toContain(`--signal: ${light.status.signal};`);
    expect(desktopCss).toContain(`--danger: ${dark.status.danger};`);
    expect(desktopCss).toContain("--focus-ring-color: var(--signal);");
    expect(desktopCss).toContain(`--focus-ring-width: ${tokens.focus.ringWidth};`);
    expect(desktopCss).toContain(`--shadow-menu: ${light.elevation.menu};`);
    expect(desktopCss).toContain(`--font-ui: ${tokens.typography.fontUiStack};`);
    expect(desktopCss).toContain(`--text-base: ${tokens.typography.typeScale.base};`);
    expect(desktopCss).toContain(`--weight-bold: ${tokens.typography.weights.bold};`);
    expect(desktopCss).toContain(`--tracking-caps: ${tokens.typography.tracking.caps};`);
    expect(desktopCss).toContain(`--space-4: ${tokens.spacing["4"]};`);
    expect(desktopCss).toContain(`--radius-md: ${tokens.radius.md};`);
    expect(desktopCss).toContain(`--motion-fast: ${tokens.motion.fast};`);
    expect(desktopCss).toContain(`--ease-standard: ${tokens.motion.easeStandard};`);
  });

  it("keeps key text pairs at WCAG AA 4.5:1 and UI pairs at 3:1", () => {
    for (const [name, palette] of Object.entries(tokens.semantic.color) as Array<
      [string, (typeof tokens.semantic.color)["light"]]
    >) {
      for (const surfaceName of ["shell", "canvas", "raised", "sidebar"] as const) {
        const surface = palette.surface[surfaceName];
        for (const text of [
          palette.text.primary,
          palette.text.secondary,
          palette.text.tertiary,
          palette.status.signal,
          palette.status.success,
          palette.status.attention,
          palette.status.danger,
        ]) {
          expect(
            contrastRatio(text, surface),
            `${name} text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrastRatio(palette.focus.ring, surface),
          `${name} focus ring on ${surfaceName}`,
        ).toBeGreaterThanOrEqual(3);
      }
      expect(
        contrastRatio(palette.text.onAccent, palette.status.signal),
        `${name} onAccent on signal`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
