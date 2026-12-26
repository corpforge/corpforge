import { describe, expect, it } from "vitest";
import {
  classifyEmbeddedPostgresFailure,
  createEmbeddedPostgresLogBuffer,
  EMBEDDED_POSTGRES_OUT_OF_MEMORY,
  EMBEDDED_POSTGRES_UNCLEAR_FAILURE,
  formatEmbeddedPostgresError,
} from "./embedded-postgres-error.js";

describe("formatEmbeddedPostgresError", () => {
  it("identifies semaphore exhaustion without recommending SQL lock changes", () => {
    const error = formatEmbeddedPostgresError(new Error(), {
      fallbackMessage: "startup failed",
      recentLogs: ["FATAL: could not create semaphores: No space left on device", "DETAIL: semget(123, 17, 03600)"],
    });
    expect(error.message).toContain("operating-system semaphores");
    expect(error.message).toContain("integration tests must not be skipped");
    expect(error.message).toContain("not disk exhaustion or a SQL lock limit");
  });
  it("adds a shared-memory hint when initdb logs expose the real cause", () => {
    const error = formatEmbeddedPostgresError("Postgres init script exited with code 1.", {
      fallbackMessage: "Failed to initialize embedded PostgreSQL cluster",
      recentLogs: [
        "running bootstrap script ...",
        "FATAL:  could not create shared memory segment: Cannot allocate memory",
        "DETAIL:  Failed system call was shmget(key=123, size=56, 03600).",
      ],
    });

    expect(error.message).toContain("could not allocate shared memory");
    expect(error.message).toContain("kern.sysv.shm");
    expect(error.message).toContain("could not create shared memory segment");
  });

  it("keeps only recent non-empty log lines in the collector", () => {
    const buffer = createEmbeddedPostgresLogBuffer(2);
    buffer.append("line one\n\n");
    buffer.append("line two");
    buffer.append("line three");

    expect(buffer.getRecentLogs()).toEqual(["line two", "line three"]);
  });
});

describe("classifyEmbeddedPostgresFailure", () => {
  it.each([
    ["Windows commit limit", ["FATAL:  could not create shared memory segment: error code 1455", "DETAIL:  Failed system call was CreateFileMapping(size=151388160, name=Global\\PostgreSQL:D:/db)."]],
    ["Windows out of memory", ["FATAL:  out of memory", "DETAIL:  Failed on request of size 8192 in memory context \"TopMemoryContext\"."]],
    ["Windows fork", ["LOG:  CreateProcess() call failed: Not enough space (error code 1455)", "LOG:  could not fork \"startup\" process: Not enough space"]],
    ["localized system text with a stable code", ["LOG:  CreateProcess() call failed: El archivo de paginación es demasiado pequeño (error code 1455)"]],
    ["reserved region", ["LOG:  could not reserve shared memory region (addr=0000000000A40000) for child 0000000000000C38: error code 8"]],
    ["Linux fork", ["LOG:  could not fork new process for connection: Cannot allocate memory"]],
    ["Linux shared memory", ["FATAL:  could not map anonymous shared memory: Cannot allocate memory", "HINT:  This error usually means that PostgreSQL's request for a shared memory segment exceeded available memory."]],
    ["timestamped lines", ["2026-12-24 02:26:56.120 CET [4120] FATAL:  out of memory"]],
    ["memory failure behind rejected clients", ["LOG:  could not fork \"checkpointer\" process: Not enough space", "FATAL:  the database system is starting up"]],
    ["fork failure whose reason Windows lost", ["LOG:  CreateProcess() call failed: Not enough space (error code 1455)", "LOG:  could not fork \"startup\" process: No error"]],
    ["memory failure after a lost client", ["FATAL:  connection to client lost", "LOG:  CreateProcess() call failed: Not enough space (error code 1455)"]],
    ["memory failure before a rejected password", ["LOG:  CreateProcess() call failed: Not enough space (error code 1455)", "FATAL:  password authentication failed for user \"corpforge\""]],
    ["memory failure before a client error on a ready server", ["LOG:  database system is ready to accept connections", "LOG:  CreateProcess() call failed: Not enough space (error code 1455)", "FATAL:  some new client message"]],
    ["memory failure before a query error that quotes a panic", ["LOG:  CreateProcess() call failed: Not enough space (error code 1455)", "2026-12-26 01:00:00.000 CET [1234] ERROR:  body has PANIC:  example"]],
    ["a numeric time zone", ["2026-12-26 01:00:00.000 -03 [1234] FATAL:  out of memory"]],
    ["memory failure after a closed socket", ["LOG:  could not receive data from client: An existing connection was forcibly closed (error code 10054)", "LOG:  CreateProcess() call failed: Not enough space (error code 1455)"]],
    ["memory failure before a closed socket", ["LOG:  CreateProcess() call failed: Not enough space (error code 1455)", "LOG:  could not receive data from client: An existing connection was forcibly closed (error code 10054)"]],
  ])("recognizes %s", (_name, logs) => {
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs })).toBe("out_of_memory");
  });

  it.each([
    ["damaged data", ["LOG:  invalid primary checkpoint record", "PANIC:  could not locate a valid checkpoint record at 0/1A2B3C8"]],
    ["damaged data after a memory warning", ["LOG:  could not fork \"io worker\" process: No error", "PANIC:  could not locate a valid checkpoint record at 0/1A2B3C8"]],
    ["an orphan block", ["FATAL:  pre-existing shared memory block is still in use", "HINT:  Check if there are any old server processes still running, and terminate them."]],
    ["a blocked child process", ["LOG:  CreateProcess() call failed: Permission denied (error code 5)", "LOG:  could not fork \"startup\" process: Permission denied"]],
    ["a fork that is not permitted", ["LOG:  could not fork \"startup\" process: Operation not permitted"]],
    ["a fork with a wrong executable", ["LOG:  could not fork \"startup\" process: Exec format error"]],
    ["a fork with an invalid argument", ["LOG:  could not fork \"startup\" process: Invalid argument"]],
    ["a full disk", ["FATAL:  could not write lock file \"postmaster.pid\": No space left on device"]],
    ["quoted user text", ["FATAL:  invalid value for parameter \"application_name\": \"out of memory\""]],
  ])("does not take %s for a memory failure", (_name, logs) => {
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs })).toBe("other");
  });

  it.each([
    ["a query error", ["ERROR:  out of memory", "LOG:  abnormal database system shutdown"]],
    ["a query warning", ["WARNING:  out of memory", "LOG:  abnormal database system shutdown"]],
    ["lost and rejected clients", ["FATAL:  connection to client lost", "FATAL:  database \"x\" does not exist", "FATAL:  sorry, too many clients already"]],
    ["a client error on a ready server", ["LOG:  database system is ready to accept connections", "FATAL:  some new client message"]],
    ["a closed socket", ["LOG:  could not receive data from client: An existing connection was forcibly closed (error code 10054)"]],
    ["a fork failure without a reason", ["LOG:  could not fork \"io worker\" process: No error"]],
    ["a query error that quotes a memory failure", ["2026-12-26 01:00:00.000 CET [1234] ERROR:  query failed: FATAL:  out of memory", "LOG:  abnormal database system shutdown"]],
    ["a query detail that quotes a memory failure", ["2026-12-26 01:00:00.000 CET [1234] DETAIL:  body has LOG:  CreateProcess() call failed: Not enough space (error code 1455)"]],
  ])("finds no cause in %s", (_name, logs) => {
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs, exitCode: 1 })).toBe("unclear");
  });

  it("does not read a cause from the later lines of a query", () => {
    const buffer = createEmbeddedPostgresLogBuffer();
    buffer.append("2026-12-26 01:00:00.000 CET [1234] ERROR:  first line\r\n\tFATAL:  out of memory\r\n");
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs: buffer.getRecentLogs() })).toBe("unclear");
  });

  it("lets a memory exit code decide before any line", () => {
    const logs = ["FATAL:  database \"x\" does not exist", "PANIC:  could not locate a valid checkpoint record at 0/1A2B3C8"];
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs, exitCode: 0xc000012d })).toBe("out_of_memory");
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs, exitCode: 0xc0000017 })).toBe("out_of_memory");
  });

  it("does not read a cause from the clients of a server that was ready", () => {
    const logs = ["FATAL:  some new client message"];
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs, wasReady: true })).toBe("unclear");
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs })).toBe("other");
  });

  it("uses the error and exit code when PostgreSQL wrote nothing", () => {
    const spawnError = (code: string) => Object.assign(new Error(`spawn ${code}`), { code, syscall: "spawn postgres.exe" });
    expect(classifyEmbeddedPostgresFailure({ error: spawnError("ENOMEM"), logs: [] })).toBe("out_of_memory");
    expect(classifyEmbeddedPostgresFailure({ error: spawnError("UNKNOWN"), logs: [] })).toBe("unclear");
    expect(classifyEmbeddedPostgresFailure({ error: spawnError("ENOENT"), logs: [] })).toBe("other");
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs: [], exitCode: 0xc000012d })).toBe("out_of_memory");
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs: [], exitCode: 0xc0000142 })).toBe("unclear");
    expect(classifyEmbeddedPostgresFailure({ error: undefined, logs: ["LOG:  starting PostgreSQL 18.1"], exitCode: 1 })).toBe("unclear");
    expect(classifyEmbeddedPostgresFailure({ error: new Error("Refusing embedded PostgreSQL recovery"), logs: [] })).toBe("other");
  });

  it("marks a formatted memory error with a stable code", () => {
    const format = (line: string) => formatEmbeddedPostgresError(undefined, { fallbackMessage: "start failed", recentLogs: [line] });
    expect(format("FATAL:  out of memory")).toMatchObject({ code: EMBEDDED_POSTGRES_OUT_OF_MEMORY });
    expect(format("PANIC:  could not locate a valid checkpoint record")).not.toHaveProperty("code");
    expect(format("LOG:  starting PostgreSQL 18.1")).toMatchObject({ code: EMBEDDED_POSTGRES_UNCLEAR_FAILURE });
  });

  it("reads the exit code of the process or of the init script", () => {
    const format = (error: unknown, exitCode?: number) =>
      formatEmbeddedPostgresError(error, { fallbackMessage: "start failed", recentLogs: [], exitCode });
    expect(format(undefined, 0xc000012d)).toMatchObject({ code: EMBEDDED_POSTGRES_OUT_OF_MEMORY });
    expect(format("Postgres init script exited with code 3221225773. Please check the logs for extra info."))
      .toMatchObject({ code: EMBEDDED_POSTGRES_OUT_OF_MEMORY });
    expect(format("Postgres init script exited with code 1. Please check the logs for extra info."))
      .toMatchObject({ code: EMBEDDED_POSTGRES_UNCLEAR_FAILURE });
  });
});
