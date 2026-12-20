import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Anchor the run to mobile/ so `include` never picks up the root CLI suite
  // when the command is executed from the repository root.
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    globals: false,
    restoreMocks: true,
    clearMocks: true,

  },
});
