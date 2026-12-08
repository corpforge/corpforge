import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listGeminiSkills,
  syncGeminiSkills,
} from "@crewforge/adapter-gemini-local/server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("gemini local skill sync", () => {
  const crewforgeKey = "enrik-0/crewforge/crewforge";
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("defaults and installs the operational Crewforge skill in the Gemini skills home", async () => {
    const home = await makeTempDir("crewforge-gemini-skill-sync-");
    cleanupDirs.add(home);

    const ctx = {
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "gemini_local",
      config: {
        env: {
          HOME: home,
        },
      },
    } as const;

    const before = await listGeminiSkills(ctx);
    expect(before.mode).toBe("persistent");
    expect(before.desiredSkills).toContain(crewforgeKey);
    expect(before.entries.find((entry) => entry.key === crewforgeKey)?.state).toBe("missing");

    const after = await syncGeminiSkills(ctx, [crewforgeKey]);
    expect(after.entries.find((entry) => entry.key === crewforgeKey)?.state).toBe("installed");
    expect((await fs.lstat(path.join(home, ".gemini", "skills", "crewforge"))).isSymbolicLink()).toBe(true);
  });
});
