import { defineConfig } from "@playwright/test";

import { harnessEnv } from "./e2e/harnessEnv";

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
    launchOptions: harnessEnv("DIRGHA_CHROME_PATH")
      ? { executablePath: harnessEnv("DIRGHA_CHROME_PATH") }
      : {},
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
