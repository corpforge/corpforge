/** Host keys a local stdio MCP server needs to find and run its executable. */
const LOCAL_STDIO_HOST_KEYS = ["PATH", "Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"] as const;

/**
 * The host part of a local stdio MCP server's environment. Credentials are
 * added by the caller.
 *
 * The desktop app runs the server with its own executable and
 * ELECTRON_RUN_AS_NODE. A connection that launches that same executable as
 * Node (for example Obsidian, which runs `process.execPath`) keeps the
 * variable: without it the app refuses to start a script (#58). Other
 * commands never receive it.
 */
export function localStdioHostEnvironment(
  command: string | null,
  hostEnv: NodeJS.ProcessEnv = process.env,
  selfExecutable: string = process.execPath,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of LOCAL_STDIO_HOST_KEYS) {
    const value = hostEnv[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  const runAsNode = hostEnv.ELECTRON_RUN_AS_NODE;
  if (command === selfExecutable && typeof runAsNode === "string" && runAsNode.length > 0) {
    env.ELECTRON_RUN_AS_NODE = runAsNode;
  }
  return env;
}
