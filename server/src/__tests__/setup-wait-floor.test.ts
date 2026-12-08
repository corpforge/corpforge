import { describe, expect, it, vi } from "vitest";

// A slow runner can need much longer than the budget a test asked for. The setup
// file raises short budgets, so these waits must survive past their own.
describe("server test wait floor", () => {
  const readyAfter = (ms: number) => {
    const readyAt = performance.now() + ms;
    return () => performance.now() >= readyAt;
  };

  it.each([undefined, 50, { timeout: 50 }])("raises the vi.waitFor budget %j", async (options) => {
    const ready = readyAfter(1_300);

    await vi.waitFor(() => expect(ready()).toBe(true), options);
  });

  it.each([undefined, { timeout: 50 }])("raises the expect.poll budget %j", async (options) => {
    await expect.poll(readyAfter(1_300), options).toBe(true);
  });
});
