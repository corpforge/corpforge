import { expect, it } from "vitest";
import { isClaudeCommandToolCall } from "./background-commands.js";

it.each([
  ["a Bash call", { kind: "execute", title: "pnpm test" }, true],
  ["a PowerShell call", { kind: "other", title: "PowerShell" }, true],
  ["a subagent call", { kind: "think", title: "Review the change" }, false],
  ["an MCP call", { kind: "other", title: "mcp__shell__PowerShell" }, false],
])("identifies %s", (_name, call, expected) => {
  expect(isClaudeCommandToolCall({ type: "tool_call", text: "", toolCallId: "call-1", ...call } as never)).toBe(expected);
});
