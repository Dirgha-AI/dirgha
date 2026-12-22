import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Startup-laziness guards (T-395 follow-up).
 *
 * `dirgha --version` and `dirgha --help` are the first thing a new user runs,
 * so they must not pull in the agent loop, provider SDKs or the TUI. These are
 * static source assertions only — no timing, no process spawning — so they are
 * cheap and deterministic in CI. The runtime proof lives in `bench/`.
 *
 * If one of these fails, the fix is to move the import inside the function
 * that needs it (`await import(...)`), not to relax the assertion.
 */
const ROOT = new URL("../../../", import.meta.url);
const read = (relativePath: string): string =>
  readFileSync(new URL(relativePath, ROOT), "utf8");

interface StaticImport {
  readonly typeOnly: boolean;
  readonly spec: string;
}

/** Every top-level static `import ... from "spec"` in a source file. */
function staticImports(source: string): StaticImport[] {
  return [...source.matchAll(/^import\s+(type\s+)?([\s\S]*?)from\s+"([^"]+)";/gm)].map(
    (match) => ({ typeOnly: Boolean(match[1]), spec: match[3] as string }),
  );
}

const isBuiltin = (spec: string): boolean => spec.startsWith("node:");

describe("CLI startup path stays lazy", () => {
  describe("bin/dirgha.mjs", () => {
    const bin = read("bin/dirgha.mjs");

    it("has no non-builtin static imports, so nothing from dist/ loads at boot", () => {
      const specs = staticImports(bin).map((entry) => entry.spec);
      expect(specs.length).toBeGreaterThan(0);
      for (const spec of specs) {
        expect(isBuiltin(spec), `bin/dirgha.mjs statically imports ${spec}`).toBe(true);
      }
    });

    it("prints --version before the dist dispatch is reached", () => {
      const versionAt = bin.indexOf('cmd === "--version"');
      const distDispatchAt = bin.indexOf("v1MainPath");
      expect(versionAt).toBeGreaterThan(-1);
      expect(distDispatchAt).toBeGreaterThan(-1);
      expect(versionAt).toBeLessThan(distDispatchAt);
    });

    it("reads the version from package.json rather than a built module", () => {
      expect(bin).toContain("package.json");
      const pkgsVersionBlock = bin.indexOf("const PKG_VERSION");
      expect(pkgsVersionBlock).toBeGreaterThan(-1);
      expect(bin.slice(pkgsVersionBlock, pkgsVersionBlock + 400)).toContain("package.json");
    });
  });

  describe("src/cli/subcommands/index.ts", () => {
    const barrel = read("src/cli/subcommands/index.ts");

    it("has no top-level static imports at all", () => {
      expect(staticImports(barrel)).toEqual([]);
      expect(barrel).not.toMatch(/^import\s/m);
    });

    it("declares every verb through entry() with a dynamic import", () => {
      const entries = barrel.match(/entry\("/g) ?? [];
      const lazyLoaders = barrel.match(/import\("\.\/[a-z0-9-]+\.js"\)/g) ?? [];
      expect(entries.length).toBeGreaterThan(40);
      expect(lazyLoaders.length).toBe(entries.length);
    });
  });

  describe("src/cli/main.ts", () => {
    const main = read("src/cli/main.ts");

    it("statically imports only builtins, flag parsing, help text and the manifest barrel", () => {
      const allowed = new Set(["./flags.js", "./help-text.js", "./subcommands/index.js"]);
      for (const { typeOnly, spec } of staticImports(main)) {
        if (isBuiltin(spec) || typeOnly) continue;
        expect(allowed.has(spec), `main.ts statically imports ${spec}`).toBe(true);
      }
    });

    it("does not statically import the TUI or any feature-heavy module", () => {
      const heavy = [
        "interactive.js",
        "ink",
        "markdown",
        "browser-qa",
        "/mcp/",
        "gateway",
        "scan",
        "/eval",
        "/tools/",
        "/providers/",
        "kernel/agent",
      ];
      const valueSpecs = staticImports(main)
        .filter((entry) => !entry.typeOnly)
        .map((entry) => entry.spec);
      for (const spec of valueSpecs) {
        for (const needle of heavy) {
          expect(spec.includes(needle), `${spec} looks eager (${needle})`).toBe(false);
        }
      }
    });
  });
});
