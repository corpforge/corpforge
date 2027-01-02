import type { Db } from "@corpforge/db";
import { vi } from "vitest";
import { createLifecycleDriver } from "../../services/agent-lifecycle-driver.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../../services/agent-lifecycle.js";

async function changeAgent(db: Db, agentId: string, command: "pauseAgent" | "resumeAgent", state: "paused" | "ready") {
  const work = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
    runHost: createLifecycleDriver(db, {} as never).runHost });
  try {
    await createAgentLifecycle(db)[command](agentId);
    await vi.waitFor(async () => {
      await work.process(agentId);
      const agent = await db.query.agents.findFirst({ where: (row, { eq }) => eq(row.id, agentId) });
      if (agent?.lifecycleState !== state) throw new Error(`The agent is ${agent?.lifecycleState}`);
    }, { timeout: 15_000, interval: 100 });
  } finally { await work.stop(); }
}

export const pauseAgentByPerson = (db: Db, agentId: string) => changeAgent(db, agentId, "pauseAgent", "paused");
export const resumePausedAgent = (db: Db, agentId: string) => changeAgent(db, agentId, "resumeAgent", "ready");
