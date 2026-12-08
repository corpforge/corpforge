import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Loaded CI runners exceed the default 5s test and 1s wait budgets, so the same
    // test would pass or fail with the speed of the machine.
    testTimeout: 60000,
    hookTimeout: 60000,
    setupFiles: ["../../scripts/vitest-isolate-home.ts", "../../server/src/__tests__/setup-wait-floor.ts"],
  },
});
