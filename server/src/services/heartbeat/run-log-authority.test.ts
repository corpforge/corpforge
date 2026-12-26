import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Db, heartbeatRuns } from "@corpforge/db";
import { LegacyControllerLeaseLostError, legacyControllerBootId } from "../legacy-controller-lease.js";
import { createRunLogWriterAuthority } from "./run-log-authority.js";

function fixture(controllerBootId = legacyControllerBootId) {
  const run = { id: randomUUID(), companyId: randomUUID(), agentId: randomUUID() } as typeof heartbeatRuns.$inferSelect;
  const where = vi.fn(async () => [{ id: run.id, runtimeMode: "legacy", controllerBootId,
    leaseExpiresAt: new Date(0), logStore: null, logRef: null }]);
  const db = { select: () => ({ from: () => ({ where }) }) } as unknown as Db;
  const controller = new AbortController();
  return { controller, where, assertAuthority: createRunLogWriterAuthority(db, run, controller.signal) };
}

describe("run log writer authority", () => {
  it("lets the same server write after a host sleep, also while a stopped run settles", async () => {
    const { controller, assertAuthority } = fixture();
    await expect(assertAuthority()).resolves.toBeUndefined();
    controller.abort(new Error("Stopped by the board"));
    await expect(assertAuthority()).resolves.toBeUndefined();
  });

  it("refuses a server that already gave up the lease while the row still names it", async () => {
    const { controller, assertAuthority } = fixture();
    controller.abort(new LegacyControllerLeaseLostError("renewal_deadline"));
    await expect(assertAuthority()).rejects.toThrow("run_log_writer_authority_lost");
  });

  it("refuses a write when the lease is lost while the row is read", async () => {
    const { controller, where, assertAuthority } = fixture();
    const read = where.getMockImplementation()!;
    where.mockImplementationOnce(async () => {
      controller.abort(new LegacyControllerLeaseLostError("renewal_deadline"));
      return read();
    });
    await expect(assertAuthority()).rejects.toThrow("run_log_writer_authority_lost");
  });

  it("refuses a run that another owner revoked", async () => {
    await expect(fixture(randomUUID()).assertAuthority()).rejects.toThrow("run_log_writer_authority_lost");
  });
});
