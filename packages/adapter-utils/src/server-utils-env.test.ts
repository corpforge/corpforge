import { describe, expect, it } from "vitest";
import { sanitizeInheritedCorpForgeEnv } from "./server-utils.js";

describe("sanitizeInheritedCorpForgeEnv", () => {
  it("drops the host-only CorpForge CLI command pointer", () => {
    expect(sanitizeInheritedCorpForgeEnv({
      CORPFORGE_CMD: "node /missing/corpforge/dist/index.js",
      CORPFORGE_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    })).toEqual({
      CORPFORGE_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    });
  });
});
