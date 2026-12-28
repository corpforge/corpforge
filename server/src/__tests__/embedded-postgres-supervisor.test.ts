import { EventEmitter } from "node:events";
import { classifyEmbeddedPostgresFailure } from "@corpforge/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmbeddedPostgresSupervisor, type SupervisedEmbeddedPostgres } from "../embedded-postgres-supervisor.js";

function createInstance(startError?: Error, logs: string[] = []) {
  const process = new EventEmitter();
  const instance: SupervisedEmbeddedPostgres = {
    process,
    recentLogs: () => logs,
    start: vi.fn(async () => { if (startError) throw startError; }),
    stop: vi.fn(async () => undefined),
  };
  return { instance, process };
}

describe("embedded PostgreSQL supervisor", () => {
  it("restarts PostgreSQL after its managed child exits unexpectedly", async () => {
    const initial = createInstance();
    const replacement = createInstance();
    const onRestarted = vi.fn();
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: () => replacement.instance,
      restartDelaysMs: [0],
      onRestarted,
    });
    initial.process.emit("exit", 137, "SIGKILL");
    await supervisor.waitForRecovery();
    expect(replacement.instance.start).toHaveBeenCalledOnce();
    expect(supervisor.current()).toBe(replacement.instance);
    expect(onRestarted).toHaveBeenCalledWith(1);
  });

  it("stops the children of the exited server before each restart until that succeeds", async () => {
    const initial = createInstance();
    Object.assign(initial.process, { pid: 4321 });
    const order: string[] = [];
    const stopOrphans = vi.fn(async (postmasters: { pid: number; exitedAt: number }[]) => {
      order.push(`stop ${postmasters.map(({ pid }) => pid)}`);
      if (order.length === 1) throw new Error("not enough memory");
    });
    const onOrphanCleanupFailed = vi.fn();
    const failures = [new Error("first"), new Error("second"), undefined];
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: () => {
        order.push("start");
        return createInstance(failures.shift()).instance;
      },
      restartDelaysMs: [0, 0, 0],
      stopOrphans,
      onOrphanCleanupFailed,
    });
    initial.process.emit("exit", 1, null);
    await supervisor.waitForRecovery();
    expect(order).toEqual(["stop 4321", "start", "stop 4321", "start", "start"]);
    expect(onOrphanCleanupFailed).toHaveBeenCalledExactlyOnceWith(expect.any(Error), [4321]);
  });

  it("cleans up after every exited server with one call per attempt while the cleanup keeps failing", async () => {
    let now = 1_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const initial = createInstance();
      Object.assign(initial.process, { pid: 100 });
      const onOrphanCleanupFailed = vi.fn();
      const stopOrphans = vi.fn(async (_postmasters: unknown) => { throw new Error("not enough memory"); });
      let created = 0;
      const supervisor = createEmbeddedPostgresSupervisor({
        initialInstance: initial.instance,
        createInstance: () => {
          created += 1;
          now += 1_000;
          const replacement = createInstance(created < 4 ? new Error("not enough memory") : undefined);
          Object.assign(replacement.process, { pid: 100 + created });
          return replacement.instance;
        },
        classifyFailure: () => "out_of_memory",
        restartDelaysMs: [0],
        memoryRetryDelaysMs: [0],
        stopOrphans,
        onOrphanCleanupFailed,
      });
      initial.process.emit("exit", 1, null);
      await supervisor.waitForRecovery();
      const exited = [
        { pid: 100, exitedAt: 1_000 },
        { pid: 101, exitedAt: 2_000 },
        { pid: 102, exitedAt: 3_000 },
        { pid: 103, exitedAt: 4_000 },
      ];
      expect(stopOrphans.mock.calls).toEqual([1, 2, 3, 4].map((count) => [exited.slice(0, count)]));
      expect(onOrphanCleanupFailed).toHaveBeenCalledTimes(4);
      expect(onOrphanCleanupFailed).toHaveBeenLastCalledWith(expect.any(Error), [100, 101, 102, 103]);
    } finally {
      dateNow.mockRestore();
    }
  });

  it("forgets the exited servers after a successful restart even when their cleanup failed", async () => {
    const initial = createInstance();
    Object.assign(initial.process, { pid: 100 });
    const replacement = createInstance();
    Object.assign(replacement.process, { pid: 101 });
    const instances = [replacement.instance, createInstance().instance];
    const stopOrphans = vi.fn(async (_postmasters: { pid: number; exitedAt: number }[]) => { throw new Error("not enough memory"); });
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: () => instances.shift()!,
      restartDelaysMs: [0, 0],
      stopOrphans,
    });
    initial.process.emit("exit", 1, null);
    await supervisor.waitForRecovery();
    replacement.process.emit("exit", 1, null);
    await supervisor.waitForRecovery();
    expect(stopOrphans.mock.calls.map(([postmasters]) => postmasters.map(({ pid }) => pid))).toEqual([[100], [101]]);
  });

  it("waits only for the running cleanup when the shutdown starts with several exited servers", async () => {
    const initial = createInstance();
    Object.assign(initial.process, { pid: 100 });
    let created = 0;
    let failRunningCleanup: ((error: Error) => void) | undefined;
    const stopOrphans = vi.fn((_postmasters: unknown) => created < 3
      ? Promise.reject(new Error("not enough memory"))
      : new Promise<void>((_resolve, reject) => { failRunningCleanup = reject; }));
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: () => {
        created += 1;
        const replacement = createInstance(new Error("not enough memory"));
        Object.assign(replacement.process, { pid: 100 + created });
        return replacement.instance;
      },
      classifyFailure: () => "out_of_memory",
      restartDelaysMs: [0],
      memoryRetryDelaysMs: [0],
      stopOrphans,
    });
    initial.process.emit("exit", 1, null);
    await vi.waitFor(() => expect(failRunningCleanup).toBeDefined());
    const callsBeforeShutdown = stopOrphans.mock.calls.length;
    const shutdown = supervisor.shutdown();
    failRunningCleanup?.(new Error("not enough memory"));
    await Promise.race([shutdown, new Promise((_resolve, reject) => setTimeout(() => reject(new Error("The shutdown did not finish")), 1_000))]);
    expect(stopOrphans).toHaveBeenCalledTimes(callsBeforeShutdown);
    expect(created).toBe(3);
  });

  it("does not restart PostgreSQL during orderly shutdown", async () => {
    const initial = createInstance();
    const createReplacement = vi.fn(() => createInstance().instance);
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: createReplacement,
      restartDelaysMs: [0],
    });
    await supervisor.shutdown();
    expect(initial.instance.stop).toHaveBeenCalledOnce();
    expect(createReplacement).not.toHaveBeenCalled();
  });

  it("does not create a replacement when the shutdown starts during the restart check", async () => {
    const initial = createInstance();
    const createReplacement = vi.fn(() => createInstance().instance);
    let finishCheck = () => {};
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: createReplacement,
      beforeRestart: () => new Promise<void>((resolve) => { finishCheck = resolve; }),
      restartDelaysMs: [0],
    });
    initial.process.emit("exit", 1, null);
    const stopped = supervisor.shutdown();
    finishCheck();
    await stopped;
    expect(createReplacement).not.toHaveBeenCalled();
  });

  it("bounds recovery attempts and reports the final failure", async () => {
    const initial = createInstance();
    const failures = [new Error("first"), new Error("second"), new Error("third")];
    const onRecoveryExhausted = vi.fn();
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: () => createInstance(failures.shift()).instance,
      restartDelaysMs: [0, 0, 0],
      onRecoveryExhausted,
    });
    initial.process.emit("exit", 1, null);
    await supervisor.waitForRecovery();
    expect(onRecoveryExhausted).toHaveBeenCalledOnce();
    expect(onRecoveryExhausted).toHaveBeenCalledWith(expect.objectContaining({ message: "third" }));
  });
});

describe("embedded PostgreSQL recovery after a memory shortage", () => {
  const outOfMemory = () => createInstance(new Error("start failed"), ["FATAL:  could not create shared memory segment: error code 1455"]).instance;
  const damagedData = () => createInstance(new Error("start failed"), ["PANIC:  could not locate a valid checkpoint record at 0/1A2B3C8"]).instance;

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function supervise(next: (attempt: number) => SupervisedEmbeddedPostgres) {
    const initial = createInstance();
    const createInstanceSpy = vi.fn(() => next(createInstanceSpy.mock.calls.length));
    const callbacks = { onWaitingForMemory: vi.fn(), onRestarted: vi.fn(), onRecoveryExhausted: vi.fn() };
    const supervisor = createEmbeddedPostgresSupervisor({
      initialInstance: initial.instance,
      createInstance: createInstanceSpy,
      classifyFailure: classifyEmbeddedPostgresFailure,
      ...callbacks,
    });
    return { initial, supervisor, createInstance: createInstanceSpy, ...callbacks };
  }

  it("keeps trying for hours and returns when memory is back", async () => {
    const replacement = createInstance();
    const test = supervise((attempt) => attempt <= 200 ? outOfMemory() : replacement.instance);
    test.initial.process.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(test.onRestarted).not.toHaveBeenCalled();
    expect(test.onRecoveryExhausted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(test.supervisor.current()).toBe(replacement.instance);
    expect(test.createInstance).toHaveBeenCalledTimes(201);
    expect(test.onRestarted).toHaveBeenCalledExactlyOnceWith(201);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits longer after each memory failure, up to one minute", async () => {
    const test = supervise(outOfMemory);
    test.initial.process.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(test.onWaitingForMemory.mock.calls.slice(0, 8).map(([wait]) => wait.delayMs))
      .toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    expect(test.onWaitingForMemory.mock.calls[0]?.[0]).toMatchObject({ attempt: 1 });
  });

  it("stops after three attempts when the data is damaged", async () => {
    const test = supervise(damagedData);
    test.initial.process.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(test.createInstance).toHaveBeenCalledTimes(3);
    expect(test.onRecoveryExhausted).toHaveBeenCalledOnce();
    expect(test.onWaitingForMemory).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops when damaged data appears after the memory is back", async () => {
    const test = supervise((attempt) => attempt <= 10 ? outOfMemory() : damagedData());
    test.initial.process.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(test.createInstance).toHaveBeenCalledTimes(13);
    expect(test.onRecoveryExhausted).toHaveBeenCalledOnce();
  });

  it("treats a failure without a cause as part of the same memory shortage", async () => {
    const silent = () => createInstance(Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN", syscall: "spawn" })).instance;
    const replacement = createInstance();
    const test = supervise((attempt) => attempt === 1 ? outOfMemory() : attempt <= 20 ? silent() : replacement.instance);
    test.initial.process.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(test.supervisor.current()).toBe(replacement.instance);
  });

  it("does not retry a failure without a cause forever when memory was never short", async () => {
    const test = supervise(() => createInstance(Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN", syscall: "spawn" })).instance);
    test.initial.process.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(test.createInstance).toHaveBeenCalledTimes(3);
    expect(test.onRecoveryExhausted).toHaveBeenCalledOnce();
  });

  it("closes at once during a wait and leaves no timer", async () => {
    const test = supervise(outOfMemory);
    test.initial.process.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const attempts = test.createInstance.mock.calls.length;
    await test.supervisor.shutdown();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(test.createInstance).toHaveBeenCalledTimes(attempts);
    expect(test.onRecoveryExhausted).not.toHaveBeenCalled();
  });

  it("bounds a database that starts and stops again and again", async () => {
    const started: Array<ReturnType<typeof createInstance>> = [];
    const test = supervise(() => {
      const next = createInstance();
      started.push(next);
      return next.instance;
    });
    test.initial.process.emit("exit", 1, null);
    for (let index = 0; index < 10; index += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      started[index]?.process.emit("exit", 1, null);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(test.onRecoveryExhausted).toHaveBeenCalledOnce();
    expect(started).toHaveLength(3);
  });

  it("counts again from zero after a stable minute", async () => {
    const started: Array<ReturnType<typeof createInstance>> = [];
    const test = supervise(() => {
      const next = createInstance();
      started.push(next);
      return next.instance;
    });
    test.initial.process.emit("exit", 1, null);
    for (let index = 0; index < 10; index += 1) {
      await vi.advanceTimersByTimeAsync(61_000);
      started[index]?.process.emit("exit", 1, null);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(started).toHaveLength(11);
    expect(test.onRecoveryExhausted).not.toHaveBeenCalled();
  });
});
