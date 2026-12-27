import { describe, expect, it } from "vitest";
import { buildOpenApiDocument } from "../routes/openapi.js";

describe("provider usage limit operations", () => {
  it.each([
    ["post", "/api/issues/{id}/provider-limit/check-now"],
    ["get", "/api/agents/{id}/provider-limit"],
    ["post", "/api/agents/{id}/provider-limit/check-now"],
  ])("publishes %s %s as board only", (method, path) => {
    const operation = buildOpenApiDocument().paths[path][method];
    expect(operation["x-corpforge-authorization"]).toMatchObject({ actor: "board" });
    expect(JSON.stringify(operation.security)).not.toContain("AgentBearerAuth");
  });
});
