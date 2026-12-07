import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CrewforgeApiClient } from "./client.js";
import { readConfigFromEnv, type CrewforgeMcpConfig } from "./config.js";
import { createToolDefinitions } from "./tools.js";

export function createCrewforgeMcpServer(config: CrewforgeMcpConfig = readConfigFromEnv()) {
  const server = new McpServer({
    name: "crewforge",
    version: "0.1.0",
  });

  const client = new CrewforgeApiClient(config);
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

export async function runServer(config: CrewforgeMcpConfig = readConfigFromEnv()) {
  const { server } = createCrewforgeMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
