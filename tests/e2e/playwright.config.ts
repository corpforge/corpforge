import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig } from "@playwright/test";

// Use a dedicated port so e2e tests always start their own server in local_trusted mode,
// even when the dev server is running on :3100 in authenticated mode.
const PORT = Number(process.env.CORPFORGE_E2E_PORT ?? 3199);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CORPFORGE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "corpforge-e2e-home-"));
const CORPFORGE_INSTANCE_ID = "playwright-e2e";
const CORPFORGE_CONFIG = path.join(CORPFORGE_HOME, "instances", CORPFORGE_INSTANCE_ID, "config.json");
const CORPFORGE_AGENT_JWT_SECRET = process.env.CORPFORGE_AGENT_JWT_SECRET ?? "playwright-e2e-agent-jwt-secret";
const CORPFORGE_DECISION_SIGNING_SECRET =
  process.env.CORPFORGE_DECISION_SIGNING_SECRET ?? "playwright-e2e-decision-signing-secret";
const CORPFORGE_TOOL_ACTION_SIGNING_SECRET =
  process.env.CORPFORGE_TOOL_ACTION_SIGNING_SECRET ?? "playwright-e2e-tool-action-signing-secret";
const PLAYWRIGHT_CHANNEL = process.env.CORPFORGE_PLAYWRIGHT_CHANNEL;

process.env.CORPFORGE_HOME = CORPFORGE_HOME;
process.env.CORPFORGE_CONFIG = CORPFORGE_CONFIG;
// Worker processes reload this config; retain the main process's server path
// for specs that seed historical database state in the throwaway instance.
process.env.CORPFORGE_E2E_SERVER_CONFIG ??= CORPFORGE_CONFIG;
// Specs that mint agent JWTs in-process (via createLocalAgentJwt) must derive
// the same per-instance signing key as the webServer, or verification fails
// with a 401 instead of authenticating as the agent.
process.env.CORPFORGE_INSTANCE_ID = CORPFORGE_INSTANCE_ID;
process.env.CORPFORGE_AGENT_JWT_SECRET = CORPFORGE_AGENT_JWT_SECRET;
process.env.CORPFORGE_DECISION_SIGNING_SECRET = CORPFORGE_DECISION_SIGNING_SECRET;
process.env.CORPFORGE_TOOL_ACTION_SIGNING_SECRET = CORPFORGE_TOOL_ACTION_SIGNING_SECRET;

// --import needs a file URL: a Windows absolute path (D:\...) reads as a URL
// scheme and the server never starts.
function fixtureImport(name: string) {
  return pathToFileURL(path.resolve(import.meta.dirname, "fixtures", name)).href;
}

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  // These suites target dedicated multi-user configurations/ports and are
  // intentionally not part of the default local_trusted e2e run.
  // The execution recovery journey needs an authenticated Codex for the native
  // runner, which the default run does not provide.
  // real-cli/** drives the installed claude/codex/opencode with real provider
  // accounts; it has its own config and workflow (e2e-real-cli.yml).
  testIgnore: ["in-feed-native/**", "real-cli/**","multi-user.spec.ts", "multi-user-authenticated.spec.ts", "execution-recovery/recovery.spec.ts"],
  timeout: 60_000,
  retries: 0,
  // All specs share one throwaway server, and several toggle instance-level
  // state (the `enableConferenceRoomChat` experimental flag) that changes
  // which UI variant renders. Run files serially so a flag flip in one spec
  // can't change the wizard/thread under another spec mid-flight.
  workers: 1,
  use: {
    baseURL: BASE_URL,
    headless: true,
    screenshot: "only-on-failure",
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        ...(PLAYWRIGHT_CHANNEL ? { channel: PLAYWRIGHT_CHANNEL } : {}),
      },
    },
  ],
  // The webServer directive bootstraps a throwaway instance and then starts it.
  // `onboard --yes --run` works in a non-interactive temp CORPFORGE_HOME.
  webServer: {
    cwd: path.resolve(import.meta.dirname, "../.."),
    // Exercise the shipped UI. Source-checkout onboarding otherwise enables
    // Vite middleware: every reload traverses thousands of modules, including
    // service-worker-intercepted requests, before React can even start.
    // Build the server's first-choice static directory so a prior package build
    // cannot shadow the UI under test with stale server/ui-dist assets.
    command: "pnpm --filter @corpforge/ui build --outDir ../server/ui-dist --emptyOutDir && node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts onboard --yes --run",
    url: `${BASE_URL}/api/health`,
    // Always boot a dedicated throwaway instance for e2e so browser tests
    // never attach to the developer's active CorpForge home/server.
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      NODE_ENV: "test",
      CORPFORGE_UI_DEV_MIDDLEWARE: "false",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${fixtureImport("agent-chat-github.mjs")} --import=${fixtureImport("ai-connection-provider.mjs")}`,
      PORT: String(PORT),
      CORPFORGE_OPEN_ON_LISTEN: "false",
      CORPFORGE_API_URL: BASE_URL,
      CORPFORGE_HOME,
      CORPFORGE_INSTANCE_ID,
      CORPFORGE_CONFIG,
      CORPFORGE_AGENT_JWT_SECRET,
      CORPFORGE_DECISION_SIGNING_SECRET,
      CORPFORGE_TOOL_ACTION_SIGNING_SECRET,
      CORPFORGE_BIND: "loopback",
      CORPFORGE_DEPLOYMENT_MODE: "local_trusted",
      CORPFORGE_DEPLOYMENT_EXPOSURE: "private",
    },
  },
  outputDir: "./test-results",
  reporter: [
    ["list"], ["html", { open: "never", outputFolder: "./playwright-report" }],
    ...(process.env.GITHUB_ACTIONS === "true"
      ? [[path.resolve(import.meta.dirname, "../../scripts/ci/oversized-test-files-playwright.mjs")] as [string]]
      : []),
    ...(process.env.CORPFORGE_CI_PROFILE === "true"
      ? [[path.resolve(import.meta.dirname, "../../scripts/ci-profile/playwright-reporter.mjs")] as [string]]
      : []),
  ],
});
