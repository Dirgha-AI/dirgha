import { defineConfig } from "@playwright/test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { harnessEnv } from "./e2e/harnessEnv";

function installedChromium(): string | undefined {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!root || !existsSync(root)) return undefined;
  const builds = readdirSync(root)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort()
    .reverse();
  for (const build of builds) {
    for (const dir of ["chrome-linux64", "chrome-linux"]) {
      const candidate = join(root, build, dir, "chrome");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const chromePath =
  harnessEnv("DIRGHA_CHROME_PATH") ?? installedChromium();

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  reporter: [
    ["list"],
    [
      "json",
      {
        outputFile:
          harnessEnv("DIRGHA_NATIVE_RESULTS_JSON") ??
          "test-results/results.json",
      },
    ],
  ],
  timeout: harnessEnv("DIRGHA_WEB_LIVE") === "1" ? 360000 : 90000,
  expect: { timeout: 15000 },
  use: {
    actionTimeout: 10000,
    headless: true,
    viewport: { width: 1440, height: 1000 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    launchOptions: chromePath ? { executablePath: chromePath } : {},
  },
  projects: [
    {
      name: "web",
      testMatch: "web.spec.ts",
      use: { browserName: "chromium" },
    },
    {
      name: "native",
      testMatch: "native.spec.ts",
      timeout: 120000,
    },
  ],
});
