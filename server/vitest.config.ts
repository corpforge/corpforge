import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@corpforge\/corpforge-runner\/live$/,
        replacement: fileURLToPath(
          new URL("../packages/corpforge-runner/src/live/index.ts", import.meta.url),
        ),
      },
      {
        find: /^@corpforge\/corpforge-runner$/,
        replacement: fileURLToPath(
          new URL("../packages/corpforge-runner/src/index.ts", import.meta.url),
        ),
      },
    ],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.mjs"],
    // Each server suite boots + tears down its own embedded Postgres in
    // beforeAll/afterAll. Under the loaded serial shard (maxWorkers=1) the
    // graceful shutdown can occasionally cross vitest's default 10s hookTimeout,
    // producing flaky "Hook timed out in 10000ms" afterAll failures on CI. Give
    // the boot/teardown hooks generous headroom: a shutdown can cross 30s on a
    // slow machine, and 60s still catches a genuinely hung hook. teardownTimeout
    // mirrors it for the same reason.
    hookTimeout: 60000,
    teardownTimeout: 60000,
    // The route/authz suites import very large modules (for example
    // src/routes/issues.ts and its dependency graph). The first test in each
    // file pays the one-time transform cost inside its own timeout budget. On
    // the loaded serial shard (maxWorkers=1) that cost can cross vitest's
    // default 5s testTimeout and fail the first test, which also lets its
    // fire-and-forget wake leak into the next test. The limit only exists to
    // stop a hung test: it must be far above what a slow runner needs, and above
    // the wait floor in setup-wait-floor.ts so a failed wait reports itself.
    testTimeout: 60000,
    isolate: true,
    maxConcurrency: 1,
    maxWorkers: 1,
    pool: "forks",
    // Server suites share process state and one embedded Postgres instance,
    // so tests inside a file must run one at a time. Do not set
    // sequence.concurrent to true.
    sequence: {
      concurrent: false,
      hooks: "list",
    },
    setupFiles: ["../scripts/vitest-isolate-home.ts", "./src/__tests__/setup-supertest.ts", "./src/__tests__/setup-wait-floor.ts"],
  },
});
