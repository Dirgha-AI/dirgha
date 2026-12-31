import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolRegistry } from "../registry.js";
import { browserTool, PLAYWRIGHT_REMEDIATION } from "../browser.js";

const missingPlaywright = () => {
  throw new Error("Cannot find module 'playwright'");
};

describe("tool dependency preflight", () => {
  afterEach(() => vi.restoreAllMocks());

  it("skips the browser tool and reports the remediation when Playwright is missing", () => {
    const warnings: string[] = [];
    const resolveDependency = vi.fn(missingPlaywright);

    const registry = createToolRegistry([browserTool], {
      resolveDependency,
      onPreflightWarning: (message) => warnings.push(message),
    });

    expect(resolveDependency).toHaveBeenCalledWith("playwright");
    expect(registry.has("browser")).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("browser");
    expect(warnings[0]).toContain("Playwright is not installed");
    expect(warnings[0]).toContain(PLAYWRIGHT_REMEDIATION);
    expect(PLAYWRIGHT_REMEDIATION).toContain(
      "npm install playwright && npx playwright install chromium",
    );
  });

  it("registers the browser tool without a warning when Playwright resolves", () => {
    const warnings: string[] = [];

    const registry = createToolRegistry([browserTool], {
      resolveDependency: () => "/node_modules/playwright/index.js",
      onPreflightWarning: (message) => warnings.push(message),
    });

    expect(registry.get("browser")).toBe(browserTool);
    expect(warnings).toEqual([]);
  });

  it("writes the preflight warning to stderr by default and leaves stdout clean", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    createToolRegistry([browserTool], { resolveDependency: missingPlaywright });

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0][0]).toContain("[dirgha] warning:");
    expect(stderr.mock.calls[0][0]).toContain(PLAYWRIGHT_REMEDIATION);
    expect(stdout).not.toHaveBeenCalled();
  });

  it("reports a missing dependency once per session even when registries rebuild", () => {
    const warnings: string[] = [];
    const options = {
      resolveDependency: missingPlaywright,
      onPreflightWarning: (message: string) => warnings.push(message),
    };

    createToolRegistry([browserTool], options);
    createToolRegistry([browserTool], options);

    expect(warnings).toHaveLength(1);
  });
});
