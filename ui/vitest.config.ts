import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      lexical: path.resolve(__dirname, "./node_modules/lexical/dist/Lexical.mjs"),
    },
  },
  test: {
    environment: "node",
    css: { include: [/motion-tokens\.css/] },
    // Loaded CI runners exceed the default 5s test and 1s wait budgets, so the same
    // test would pass or fail with the speed of the machine.
    testTimeout: 60000,
    hookTimeout: 60000,
    setupFiles: ["./vitest.setup.ts", "../server/src/__tests__/setup-wait-floor.ts"],
  },
});
