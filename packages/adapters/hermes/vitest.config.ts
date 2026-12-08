import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["../../../scripts/vitest-isolate-home.ts"],
    exclude: ["dist/**", "node_modules/**"],
  },
});
