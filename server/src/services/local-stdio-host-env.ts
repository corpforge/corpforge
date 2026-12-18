/** Host keys a local stdio MCP server needs to find and run its executable. */
const LOCAL_STDIO_HOST_KEYS = ["PATH", "Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"] as const;

/**
 * The host part of a local stdio MCP server's environment. Credentials are
 * added by the caller.
 */
export function localStdioHostEnvironment(hostEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of LOCAL_STDIO_HOST_KEYS) {
    const value = hostEnv[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  return env;
}

/**
 * The environment to spawn a local stdio MCP server with, given the command
 * the gateway actually runs.
 *
 * The desktop app runs the server with its own executable and
 * ELECTRON_RUN_AS_NODE. A connection that launches that same executable as
 * Node (for example Obsidian, whose command is resolved per connection to
 * `process.execPath`) keeps the variable: without it the app refuses to start
 * a script (#58). Other commands never receive it.
 */
export function localStdioSpawnEnvironment(
  env: NodeJS.ProcessEnv,
  command: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
  selfExecutable: string = process.execPath,
): NodeJS.ProcessEnv {
  const runAsNode = hostEnv.ELECTRON_RUN_AS_NODE;
  if (command !== selfExecutable || typeof runAsNode !== "string" || runAsNode.length === 0) return env;
  return { ...env, ELECTRON_RUN_AS_NODE: runAsNode };
}
