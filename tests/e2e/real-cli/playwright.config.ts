import path from "node:path";
import { defineConfig } from "@playwright/test";
import base from "../playwright.config";

// Real-CLI journeys (issue #63): each test drives the installed `claude`,
// `codex` or `opencode` binary through a real provider. They spend real quota,
// so they never run in the default `test:e2e` discovery; run them with
// `pnpm test:e2e:real-cli` or the `e2e-real-cli.yml` workflow.
export default defineConfig({
  ...base,
  testDir: import.meta.dirname,
  testMatch: "*.spec.ts",
  testIgnore: [],
  // One real model turn plus agent verification. Slow free models need room.
  timeout: 20 * 60_000,
  // A cold start builds the UI and applies every migration; on a Windows
  // runner that takes longer than the base suite's two minutes.
  webServer: { ...(base.webServer as Exclude<typeof base.webServer, unknown[] | undefined>), timeout: 10 * 60_000 },
  outputDir: path.join(import.meta.dirname, "test-results"),
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: path.join(import.meta.dirname, "playwright-report") }],
  ],
});
