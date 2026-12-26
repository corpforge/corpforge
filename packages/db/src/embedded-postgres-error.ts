const DEFAULT_RECENT_LOG_LIMIT = 40;
const RECENT_LOG_SUMMARY_LINES = 8;

export const EMBEDDED_POSTGRES_OUT_OF_MEMORY = "EMBEDDED_POSTGRES_OUT_OF_MEMORY";

export const EMBEDDED_POSTGRES_UNCLEAR_FAILURE = "EMBEDDED_POSTGRES_UNCLEAR_FAILURE";
export const EMBEDDED_POSTGRES_SERVER_FLAGS = ["-c", "lc_messages=C"];

export type EmbeddedPostgresFailure = "out_of_memory" | "unclear" | "other";

const WINDOWS_MEMORY_ERROR_CODES = new Set([8, 14, 1450, 1455]);
const MEMORY_EXIT_CODES = new Set([0xc0000017, 0xc000012d]);
const SERVER_LINE = /^(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? \S+ \[\d+\] )?(LOG|FATAL|PANIC):\s+(.*)$/;
const READY = /^database system is ready to accept connections/;
const CLIENT_FATAL =
  /^(?:the database system is |terminating |connection to client lost|canceling authentication |(?:database|role) ".*" does not exist|role ".*" is not permitted to log in|permission denied for database |sorry, too many clients already|remaining connection slots are reserved|too many connections for |no pg_hba\.conf entry |pg_hba\.conf rejects |\S+ authentication failed for user |no PostgreSQL user name |unsupported frontend protocol )/;
const MEMORY_TEXT =
  /^out of memory\b|: out of memory\b|(?:could not|failed)\b.*: (?:Cannot allocate memory|Not enough space|out of memory)\s*$/;
const PROCESS_LAUNCH = /^(?:CreateProcess\(\) call failed|could not fork |could not reserve shared memory region )/;
const LOST_REASON = /: (?:No error|Resource temporarily unavailable)\s*$/;

function explainLine(severity: string, text: string, wasReady: boolean): EmbeddedPostgresFailure {
  if (severity === "FATAL" && CLIENT_FATAL.test(text)) return "unclear";
  const code = /\berror code (\d+)\b/.exec(text)?.[1];
  if (code ? WINDOWS_MEMORY_ERROR_CODES.has(Number(code)) : MEMORY_TEXT.test(text)) return "out_of_memory";
  if (severity === "LOG") return PROCESS_LAUNCH.test(text) && !LOST_REASON.test(text) ? "other" : "unclear";
  return severity === "FATAL" && wasReady ? "unclear" : "other";
}

function explainLogs(logs: string[], wasReady: boolean): EmbeddedPostgresFailure {
  let cause: EmbeddedPostgresFailure = "unclear";
  let ready = wasReady;
  for (const line of logs) {
    const [, severity, text] = SERVER_LINE.exec(line) ?? [];
    if (!severity || text === undefined) continue;
    ready ||= READY.test(text);
    const explained = explainLine(severity, text, ready);
    if (explained !== "unclear") cause = explained;
  }
  return cause;
}

export function classifyEmbeddedPostgresFailure(input: {
  error: unknown;
  logs: string[];
  exitCode?: number | null;
  wasReady?: boolean;
}): EmbeddedPostgresFailure {
  const exitCode = input.exitCode ?? initScriptExitCode(input.error);
  if (exitCode !== null && MEMORY_EXIT_CODES.has(exitCode)) return "out_of_memory";
  const cause = explainLogs(input.logs, input.wasReady ?? false);
  if (cause !== "unclear" || !(input.error instanceof Error)) return cause;
  const { code } = input.error as NodeJS.ErrnoException;
  if (code === "ENOMEM") return "out_of_memory";
  return code === "UNKNOWN" ? "unclear" : "other";
}

function initScriptExitCode(error: unknown): number | null {
  const code = typeof error === "string" ? /^Postgres init script exited with code (\d+)/.exec(error)?.[1] : null;
  return code ? Number(code) : null;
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
        const line = rawLine.trimEnd();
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
    exitCode?: number | null;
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
  const failure = classifyEmbeddedPostgresFailure({ error, logs: recentLogs, exitCode: input.exitCode });
  if (failure === "other") return formatted;
  return Object.assign(formatted, {
    code: failure === "out_of_memory" ? EMBEDDED_POSTGRES_OUT_OF_MEMORY : EMBEDDED_POSTGRES_UNCLEAR_FAILURE,
  });
}
