import { describe, expect, it } from "vitest";
import { sanitizeInheritedCorpforgeEnv } from "./server-utils.js";

describe("sanitizeInheritedCorpforgeEnv", () => {
  it("drops the host-only CorpForge CLI command pointer", () => {
    expect(sanitizeInheritedCorpforgeEnv({
      CORPFORGE_CMD: "node /missing/corpforge/dist/index.js",
      CORPFORGE_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    })).toEqual({
      CORPFORGE_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    });
  });
});
