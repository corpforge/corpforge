import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Db } from "@crewforge/db";
import { companySkillService } from "../services/company-skills.js";

// Nonempty selection now first acquires a dedicated connection. Route that
// connection to the same fail-on-access fixture; empty selection must skip it.
vi.mock("@crewforge/db", async importOriginal => ({
  ...await importOriginal<typeof import("@crewforge/db")>(),
  withDedicatedDbConnection: <T>(database: Db, action: (connection: Db) => Promise<T>) => action(database),
}));

const databaseAccess = new Error("Runtime selection touched the inventory database");
const db = new Proxy({} as Db, { get() { throw databaseAccess; } });

it.each([
  { onlyKeys: new Set<string>() },
  { onlyKeys: new Set<string>(), includeLegacy: true, selectionConfig: { crewforgeSkillSync: { desiredSkills: ["selected"] } } },
  { selectionConfig: {} },
  { selectionConfig: { crewforgeSkillSync: { desiredSkills: [] } } },
  { selectionConfig: { crewforgeSkillSync: { desiredSkills: [" ", null, {}] } } },
])("does no inventory work for an empty runtime selection: %o", async options => {
  await expect(companySkillService(db).listRuntimeSkillEntries(randomUUID(), options)).resolves.toEqual([]);
});

it.each([
  {},
  { includeLegacy: true, selectionConfig: {} },
  { includeLegacy: true, selectionConfig: { crewforgeSkillSync: { desiredSkills: [] } } },
  { selectionConfig: { crewforgeSkillSync: { desiredSkills: ["selected"] } } },
  { onlyKeys: new Set(["selected"]), selectionConfig: {} },
])("retains inventory resolution for a requested or legacy skill set: %o", async options => {
  await expect(companySkillService(db).listRuntimeSkillEntries(randomUUID(), options)).rejects.toBe(databaseAccess);
});
