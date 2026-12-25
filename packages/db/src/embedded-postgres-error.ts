const DEFAULT_RECENT_LOG_LIMIT = 40;
const RECENT_LOG_SUMMARY_LINES = 8;

export const EMBEDDED_POSTGRES_OUT_OF_MEMORY = "EMBEDDED_POSTGRES_OUT_OF_MEMORY";

export type EmbeddedPostgresFailure = "out_of_memory" | "unclear" | "other";

const WINDOWS_MEMORY_ERROR_CODES = new Set([8, 14, 1450, 1455]);
const MEMORY_EXIT_CODES = new Set([0xc0000017, 0xc000012d]);
const SEVERITY = /(?:^|\s)(?:DEBUG\d?|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC):\s+/;
const FATAL_SEVERITY = /(?:^|\s)(?:FATAL|PANIC):\s+/;
const CLIENT_REJECTION = /(?:FATAL):\s+(?:the database system is |terminating )/;
const MEMORY_TEXT =
  /(?:^|:\s+)out of memory\b|(?:could not|failed)\b.*: (?:Cannot allocate memory|Not enough space|out of memory)\s*$/;

function detectMemoryLine(line: string): EmbeddedPostgresFailure {
  const code = /\berror code (\d+)\b/.exec(line)?.[1];
  if (code) return WINDOWS_MEMORY_ERROR_CODES.has(Number(code)) ? "out_of_memory" : "other";
  if (MEMORY_TEXT.test(line)) return "out_of_memory";
  if (!/:\s+could not fork /.test(line)) return "unclear";
  return /: (?:Permission denied|No such file or directory)\s*$/.test(line) ? "other" : "out_of_memory";
}

export function classifyEmbeddedPostgresFailure(input: {
  error: unknown;
  logs: string[];
  exitCode?: number | null;
}): EmbeddedPostgresFailure {
  const lines = input.logs.filter((line) => SEVERITY.test(line) && !CLIENT_REJECTION.test(line));
  const fatal = lines.filter((line) => FATAL_SEVERITY.test(line)).at(-1);
  if (fatal) return detectMemoryLine(fatal) === "out_of_memory" ? "out_of_memory" : "other";

  const evidence = lines.map(detectMemoryLine);
  if (evidence.includes("other")) return "other";
  if (evidence.includes("out_of_memory")) return "out_of_memory";

  if (input.exitCode != null && MEMORY_EXIT_CODES.has(input.exitCode)) return "out_of_memory";
  if (!(input.error instanceof Error)) return "unclear";
  const { code } = input.error as NodeJS.ErrnoException;
  if (code === "ENOMEM") return "out_of_memory";
  return code === "UNKNOWN" ? "unclear" : "other";
}

function toError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) return error;
  if (error === undefined) return new Error(fallbackMessage);
  if (typeof error === "string") return new Error(`${fallbackMessage}: ${error}`);

  try {
    return new Error(`${fallbackMessage}: ${JSON.stringify(error)}`);
  } catch {
    return new Error(`${fallbackMessage}: ${String(error)}`);
  }
}

function summarizeRecentLogs(recentLogs: string[]): string | null {
  if (recentLogs.length === 0) return null;
  return recentLogs
    .slice(-RECENT_LOG_SUMMARY_LINES)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" | ");
}

function detectEmbeddedPostgresHint(recentLogs: string[]): string | null {
  const haystack = recentLogs.join("\n").toLowerCase();
  if (haystack.includes("could not create semaphores") || haystack.includes("semget(")) {
    return "Embedded PostgreSQL could not allocate operating-system semaphores. " +
      "Check for stale PostgreSQL IPC resources and unfinished test servers. " +
      "This is not disk exhaustion or a SQL lock limit; integration tests must not be skipped.";
  }
  if (!haystack.includes("could not create shared memory segment")) {
    return null;
  }

  return (
    "Embedded PostgreSQL bootstrap could not allocate shared memory. " +
    "On macOS, this usually means the host's kern.sysv.shm* limits are too low for another local PostgreSQL cluster. " +
    "Stop other local PostgreSQL servers or raise the shared-memory sysctls, then retry."
  );
}

export function createEmbeddedPostgresLogBuffer(limit = DEFAULT_RECENT_LOG_LIMIT): {
  append(message: unknown): void;
  getRecentLogs(): string[];
} {
  const recentLogs: string[] = [];

  return {
    append(message: unknown) {
      const text =
        typeof message === "string"
          ? message
          : message instanceof Error
            ? message.message
            : String(message ?? "");

      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        recentLogs.push(line);
        if (recentLogs.length > limit) {
          recentLogs.splice(0, recentLogs.length - limit);
        }
      }
    },
    getRecentLogs() {
      return [...recentLogs];
    },
  };
}

export function formatEmbeddedPostgresError(
  error: unknown,
  input: {
    fallbackMessage: string;
    recentLogs?: string[];
  },
): Error {
  const baseError = toError(error, input.fallbackMessage);
  const recentLogs = input.recentLogs ?? [];
  const parts = [baseError.message];
  const hint = detectEmbeddedPostgresHint([baseError.message, ...recentLogs]);
  const recentSummary = summarizeRecentLogs(recentLogs);

  if (hint) {
    parts.push(hint);
  }
  if (recentSummary) {
    parts.push(`Recent embedded Postgres logs: ${recentSummary}`);
  }

  const formatted = new Error(parts.join(" "));
  return classifyEmbeddedPostgresFailure({ error, logs: recentLogs }) === "out_of_memory"
    ? Object.assign(formatted, { code: EMBEDDED_POSTGRES_OUT_OF_MEMORY })
    : formatted;
}
