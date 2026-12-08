import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CorpforgeApiClient } from "./client.js";
import { readConfigFromEnv, type CorpforgeMcpConfig } from "./config.js";
import { createToolDefinitions } from "./tools.js";

export function createCorpforgeMcpServer(config: CorpforgeMcpConfig = readConfigFromEnv()) {
  const server = new McpServer({
    name: "corpforge",
    version: "0.1.0",
  });

  const client = new CorpforgeApiClient(config);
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

export async function runServer(config: CorpforgeMcpConfig = readConfigFromEnv()) {
  const { server } = createCorpforgeMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
