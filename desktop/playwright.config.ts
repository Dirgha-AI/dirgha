import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  reporter: [
    ["list"],
    ["json", { outputFile: process.env.DEEPCODE_NATIVE_RESULTS_JSON ?? "test-results/results.json" }],
  ],
  timeout: process.env.DEEPCODE_WEB_LIVE === "1" ? 360000 : 90000,
  expect: { timeout: 15000 },
  use: {
    actionTimeout: 10000,
    headless: true,
    viewport: { width: 1440, height: 1000 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    launchOptions: process.env.DEEPCODE_CHROME_PATH
      ? { executablePath: process.env.DEEPCODE_CHROME_PATH }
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
