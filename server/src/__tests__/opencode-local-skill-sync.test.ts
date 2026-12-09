import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listOpenCodeSkills,
  syncOpenCodeSkills,
} from "@corpforge/adapter-opencode-local/server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("opencode local skill sync", () => {
  const corpforgeKey = "corpforge/corpforge/corpforge";
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("defaults and installs the operational CorpForge skill in the shared Claude/OpenCode skills home", async () => {
    const home = await makeTempDir("corpforge-opencode-skill-sync-");
    cleanupDirs.add(home);

    const ctx = {
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "opencode_local",
      config: {
        env: {
          HOME: home,
        },
      },
    } as const;

    const before = await listOpenCodeSkills(ctx);
    expect(before.mode).toBe("persistent");
    expect(before.warnings).toContain("OpenCode currently uses the shared Claude skills home (~/.claude/skills).");
    expect(before.desiredSkills).toContain(corpforgeKey);
    expect(before.entries.find((entry) => entry.key === corpforgeKey)?.state).toBe("missing");

    const after = await syncOpenCodeSkills(ctx, [corpforgeKey]);
    expect(after.entries.find((entry) => entry.key === corpforgeKey)?.state).toBe("installed");
    expect((await fs.lstat(path.join(home, ".claude", "skills", "corpforge"))).isSymbolicLink()).toBe(true);
  });
});
