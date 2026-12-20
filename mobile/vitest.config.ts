import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Anchor the run to mobile/ so `include` never picks up the root CLI suite
  // when the command is executed from the repository root.
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    // The a11y/approvals/observability/push suites import `node:test`, which
    // Vite cannot bundle; they run under `npm test` (node --test) instead.
    exclude: [
      "src/a11y/**",
      "src/approvals/**",
      "src/observability/**",
      "src/push/**",
      "test/**",
    ],
    globals: false,
    restoreMocks: true,
    clearMocks: true,

  },
});
