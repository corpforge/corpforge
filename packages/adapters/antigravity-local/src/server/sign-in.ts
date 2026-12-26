import type { RunProcessResult } from "@corpforge/adapter-utils/server-utils";
import { isAntigravityAuthRequiredError, isAntigravitySignInNetworkError } from "./parse.js";
import {
  isAntigravityStoreUnsupportedError,
  STORE_UNSUPPORTED_CODE,
  STORE_UNSUPPORTED_HINT,
  STORE_UNSUPPORTED_MESSAGE,
} from "./store.js";
import { firstNonEmptyLine } from "./utils.js";

export const SIGN_IN_CHECK_TIMEOUT_SEC = 30;
export const AUTH_REQUIRED_CODE = "antigravity_auth_required";
export const NETWORK_UNAVAILABLE_CODE = "antigravity_network_unavailable";
export const SIGN_IN_HINT = "Run `agy login` on the CorpForge host.";

export interface AntigravitySignInProblem {
  code: string;
  message: string;
  hint: string | null;
}

export function readAntigravitySignInProblem(
  check: Pick<RunProcessResult, "exitCode" | "signal" | "timedOut" | "stdout" | "stderr">,
  sessionLinkError: string | null,
): AntigravitySignInProblem | null {
  const ended = !check.timedOut && !check.signal && check.exitCode !== null;
  if (ended && check.exitCode === 0) return null;
  const output = `${check.stderr}\n${check.stdout}`;
  const detail = firstNonEmptyLine(output);
  if (ended && isAntigravityStoreUnsupportedError(check.stderr)) {
    return { code: STORE_UNSUPPORTED_CODE, message: STORE_UNSUPPORTED_MESSAGE, hint: STORE_UNSUPPORTED_HINT };
  }
  if (ended && isAntigravitySignInNetworkError(output)) {
    return { code: NETWORK_UNAVAILABLE_CODE, message: detail, hint: null };
  }
  if (ended && isAntigravityAuthRequiredError(output)) {
    return sessionLinkError
      ? {
          code: "antigravity_session_link_failed",
          message: `CorpForge could not link your Antigravity session to its own conversation store: ${sessionLinkError}.`,
          hint: "Let the user that runs CorpForge create symbolic links in `~/.gemini/corpforge-antigravity`. On Windows, turn on Developer Mode. Then start the run again.",
        }
      : { code: AUTH_REQUIRED_CODE, message: "Antigravity CLI is not signed in.", hint: SIGN_IN_HINT };
  }
  const reason = check.timedOut
    ? `did not answer within ${SIGN_IN_CHECK_TIMEOUT_SEC} seconds`
    : check.signal
      ? `was terminated by signal ${check.signal}`
      : `failed with code ${check.exitCode ?? -1}`;
  return {
    code: "antigravity_sign_in_check_failed",
    message: `The Antigravity sign-in check ${reason}${detail ? `: ${detail}` : "."}`,
    hint: "Run `agy login --status` on the CorpForge host to see the problem.",
  };
}
