import type { CLIAdapterModule } from "@corpforge/adapter-utils";
import { printClaudeStreamEvent } from "@corpforge/adapter-claude-local/cli";
import { printCodexStreamEvent } from "@corpforge/adapter-codex-local/cli";
import { printCursorStreamEvent } from "@corpforge/adapter-cursor-local/cli";
import { printCursorCloudEvent } from "@corpforge/adapter-cursor-cloud/cli";
import { printGeminiStreamEvent } from "@corpforge/adapter-gemini-local/cli";
import { printGrokStreamEvent } from "@corpforge/adapter-grok-local/cli";
import { printKimiStreamEvent } from "@corpforge/adapter-kimi-local/cli";
import { printAntigravityStreamEvent } from "@corpforge/adapter-antigravity-local/cli";
import { printKiroStreamEvent } from "@corpforge/adapter-kiro-local/cli";
import { formatStdoutEvent as printHermesGatewayStreamEvent } from "@corpforge/hermes-corpforge-adapter/gateway/cli";
import { printHermesStreamEvent } from "@corpforge/hermes-corpforge-adapter/cli";
import { printOpenCodeStreamEvent } from "@corpforge/adapter-opencode-local/cli";
import { printPiStreamEvent } from "@corpforge/adapter-pi-local/cli";
import { printOpenClawGatewayStreamEvent } from "@corpforge/adapter-openclaw-gateway/cli";
import { processCLIAdapter } from "./process/index.js";
import { httpCLIAdapter } from "./http/index.js";

const claudeLocalCLIAdapter: CLIAdapterModule = {
  type: "claude_local",
  formatStdoutEvent: printClaudeStreamEvent,
};

const codexLocalCLIAdapter: CLIAdapterModule = {
  type: "codex_local",
  formatStdoutEvent: printCodexStreamEvent,
};

const openCodeLocalCLIAdapter: CLIAdapterModule = {
  type: "opencode_local",
  formatStdoutEvent: printOpenCodeStreamEvent,
};

const piLocalCLIAdapter: CLIAdapterModule = {
  type: "pi_local",
  formatStdoutEvent: printPiStreamEvent,
};

const cursorLocalCLIAdapter: CLIAdapterModule = {
  type: "cursor",
  formatStdoutEvent: printCursorStreamEvent,
};

const cursorCloudCLIAdapter: CLIAdapterModule = {
  type: "cursor_cloud",
  formatStdoutEvent: printCursorCloudEvent,
};

const geminiLocalCLIAdapter: CLIAdapterModule = {
  type: "gemini_local",
  formatStdoutEvent: printGeminiStreamEvent,
};

const grokLocalCLIAdapter: CLIAdapterModule = {
  type: "grok_local",
  formatStdoutEvent: printGrokStreamEvent,
};

const antigravityLocalCLIAdapter: CLIAdapterModule = {
  type: "antigravity_local",
  formatStdoutEvent: printAntigravityStreamEvent,
};

const kiroLocalCLIAdapter: CLIAdapterModule = {
  type: "kiro_local",
  formatStdoutEvent: printKiroStreamEvent,
};

const kimiLocalCLIAdapter: CLIAdapterModule = {
  type: "kimi_local",
  formatStdoutEvent: printKimiStreamEvent,
};

const hermesGatewayCLIAdapter: CLIAdapterModule = {
  type: "hermes_gateway",
  formatStdoutEvent: printHermesGatewayStreamEvent,
};

const hermesLocalCLIAdapter: CLIAdapterModule = {
  type: "hermes_local",
  formatStdoutEvent: printHermesStreamEvent,
};

const openclawGatewayCLIAdapter: CLIAdapterModule = {
  type: "openclaw_gateway",
  formatStdoutEvent: printOpenClawGatewayStreamEvent,
};

const adaptersByType = new Map<string, CLIAdapterModule>(
  [
    claudeLocalCLIAdapter,
    codexLocalCLIAdapter,
    openCodeLocalCLIAdapter,
    piLocalCLIAdapter,
    cursorLocalCLIAdapter,
    cursorCloudCLIAdapter,
    geminiLocalCLIAdapter,
    grokLocalCLIAdapter,
    kimiLocalCLIAdapter,
    antigravityLocalCLIAdapter,
    kiroLocalCLIAdapter,
    hermesGatewayCLIAdapter,
    hermesLocalCLIAdapter,
    openclawGatewayCLIAdapter,
    processCLIAdapter,
    httpCLIAdapter,
  ].map((a) => [a.type, a]),
);

export function getCLIAdapter(type: string): CLIAdapterModule {
  return adaptersByType.get(type) ?? processCLIAdapter;
}
