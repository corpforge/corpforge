import { isUtf8 } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { badRequest } from "../errors.js";

/**
 * `express.json` verify hook: rejects damaged text and keeps the exact request
 * bytes.
 *
 * The parser silently replaces bytes that are not UTF-8 with U+FFFD, so a client
 * with a broken encoding (typically `curl -d` from Git Bash on Windows) would
 * get its text stored corrupted. Checking the bytes, not the decoded string,
 * still accepts a U+FFFD that the client really sent.
 */
export function captureRawBody(
  req: IncomingMessage,
  _res: ServerResponse,
  buf: Buffer,
  encoding: string,
) {
  if (encoding === "utf-8" && !isUtf8(buf)) {
    throw badRequest(
      "Request body is not valid UTF-8. Nothing was saved. Send the body on stdin (curl --data-binary @- with a quoted heredoc) or from a UTF-8 file, not as a command-line argument: Git Bash on Windows corrupts accents and emoji in arguments. In PowerShell do not pipe the text to curl; use Invoke-RestMethod with -ContentType 'application/json; charset=utf-8'.",
      { code: "invalid_utf8_body" },
    );
  }
  (req as unknown as { rawBody: Buffer }).rawBody = buf;
}
