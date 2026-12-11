import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { mcpGatewayProtocolRoutes } from "../routes/tool-gateway.js";
import { ToolGatewayHttpError, type ToolGatewayService } from "../services/tool-gateway.js";

function appWithGatewayError(error: ToolGatewayHttpError) {
  const gateway = { executeTool: vi.fn(async () => { throw error; }) } as unknown as ToolGatewayService;
  const app = express();
  app.use(express.json());
  app.use(mcpGatewayProtocolRoutes(gateway));
  return app;
}

function appWithGatewayResult(result: unknown) {
  const gateway = { executeTool: vi.fn(async () => result) } as unknown as ToolGatewayService;
  const app = express();
  app.use(express.json());
  app.use(mcpGatewayProtocolRoutes(gateway));
  return app;
}

describe("MCP gateway tools/call results", () => {
  it("omits structuredContent when the result has no structured data, as MCP requires an object", async () => {
    const response = await request(appWithGatewayResult({ invocationId: "inv", status: "replayed", tool: "browser_navigate", result: { content: "{\"url\":\"http://localhost/\"}" } }))
      .post("/mcp/gateways/gw_test")
      .set("authorization", "Bearer token")
      .send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "browser_navigate", arguments: { url: "http://localhost/" } } });

    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({ content: [{ type: "text", text: "{\"url\":\"http://localhost/\"}" }], isError: false });
  });

  it("keeps structured data that is an object", async () => {
    const response = await request(appWithGatewayResult({ status: "completed", result: { content: "{}", data: { structuredContent: { ok: true } } } }))
      .post("/mcp/gateways/gw_test")
      .set("authorization", "Bearer token")
      .send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "x", arguments: {} } });

    expect(response.body.result.structuredContent).toEqual({ structuredContent: { ok: true } });
  });
});

describe("MCP gateway tools/call errors", () => {
  it("returns arguments that do not match the tool schema as a tool result the agent can fix (#10)", async () => {
    const message = "The arguments for move_file do not match its input schema. Expected properties: oldPath (required).";
    const response = await request(appWithGatewayError(
      new ToolGatewayHttpError(422, message, "invalid_tool_arguments", { tool: "move_file" }),
    ))
      .post("/mcp/gateways/gw_test")
      .set("authorization", "Bearer token")
      .send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "move_file", arguments: { from: "a" } } });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: message }], isError: true },
    });
  });

  it("keeps an approval request as a protocol error", async () => {
    const response = await request(appWithGatewayError(
      new ToolGatewayHttpError(409, "Tool action requires approval", "approval_required"),
    ))
      .post("/mcp/gateways/gw_test")
      .set("authorization", "Bearer token")
      .send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "move_file", arguments: {} } });

    expect(response.status).toBe(409);
    expect(response.body.error.data.reasonCode).toBe("approval_required");
  });
});
