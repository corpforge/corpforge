import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CorpForgeApiClient } from "./client.js";
import { readConfigFromEnv, type CorpForgeMcpConfig } from "./config.js";
import { createToolDefinitions } from "./tools.js";

export function createCorpForgeMcpServer(config: CorpForgeMcpConfig = readConfigFromEnv()) {
  const server = new McpServer({
    name: "corpforge",
    version: "0.1.0",
  });

  const client = new CorpForgeApiClient(config);
  const tools = createToolDefinitions(client);
  for (const tool of tools) {
    server.tool(tool.name, tool.description, tool.schema.shape, tool.execute);
  }

  return {
    server,
    tools,
    client,
  };
}

export async function runServer(config: CorpForgeMcpConfig = readConfigFromEnv()) {
  const { server } = createCorpForgeMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
