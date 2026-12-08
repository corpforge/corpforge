import { describe, expect, it } from "vitest";
import { sanitizeInheritedCrewforgeEnv } from "./server-utils.js";

describe("sanitizeInheritedCrewforgeEnv", () => {
  it("drops the host-only Crewforge CLI command pointer", () => {
    expect(sanitizeInheritedCrewforgeEnv({
      CREWFORGE_CMD: "node /missing/crewforge/dist/index.js",
      CREWFORGE_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    })).toEqual({
      CREWFORGE_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    });
  });
});
