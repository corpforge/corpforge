import { isUtf8 } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { badRequest } from "../errors.js";

/** Code and URLs use "?" in ways that prose does not. */
const NOT_PROSE = /```[\s\S]*?```|`[^`]*`|\bhttps?:\/\/[^\s"\\]+|\?[\w.-]+=/g;

/**
 * A "?" that no real question produces: inside a word, doubled, on its own, or
 * before a lowercase word or more punctuation.
 */
const REPLACED_CHARACTER = /[A-Za-z]\?[A-Za-z]|\?\?|(?:\s|\\n)\?(?=\s|"|\\n)|[A-Za-z]\?(?= [a-z]|[.,;:])/;

/**
 * Whether the client already turned its text into "?" before sending it. Windows
 * PowerShell does this when it pipes to curl, and Git Bash does it to emoji. The
 * result is valid UTF-8, so only its shape shows the loss. A real question that
 * matches can be sent with the JSON escape \u003f.
 */
function hasReplacedCharacters(req: IncomingMessage, buf: Buffer) {
  // Only the shell clients that do this, and only a body with nothing but ASCII.
  if (!/^curl\/|PowerShell/i.test(req.headers["user-agent"] ?? "")) return false;
  // A PowerShell console set to UTF-8 puts a BOM before the ASCII it pipes.
  const text = buf.subarray(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0);
  if (!text.includes("?") || text.some((byte) => byte > 0x7f)) return false;
  const prose = text.toString("latin1").replace(NOT_PROSE, " ");
  // PowerShell ends what it pipes with CRLF; there any "?" is suspect.
  return prose.endsWith("\r\n") ? prose.includes("?") : REPLACED_CHARACTER.test(prose);
}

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
  if (encoding === "utf-8" && hasReplacedCharacters(req, buf)) {
    throw badRequest(
      "Request body lost characters before it was sent: it has \"?\" where accents or emoji were. Nothing was saved. Send UTF-8: in PowerShell use Invoke-RestMethod with -ContentType 'application/json; charset=utf-8' and do not pipe to curl; in Git Bash use curl --data-binary @- with a quoted heredoc. If the question marks are real, write them as \\u003f in the JSON.",
      { code: "lossy_request_body" },
    );
  }
  (req as unknown as { rawBody: Buffer }).rawBody = buf;
}
