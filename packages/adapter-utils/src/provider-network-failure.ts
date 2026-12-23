const NETWORK_ERROR_CODE_RE =
  /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ConnectionRefused|ConnectionReset|FailedToOpenSocket)\b/i;

const NETWORK_ERROR_TEXT_RE =
  /\bfetch failed\b|\bsocket hang up\b|\bconnection (?:error|refused|reset|timed out)\b|\bnetwork is unreachable\b|\bno route to host\b|\bno such host\b|\bi\/o timeout\b|\bdns error\b|\bfailed to lookup address\b|\btemporary failure in name resolution\b|\berror sending request for url\b|\bdispatch failure\b/i;

const OTHER_SERVICE_RE = /mcp/i;

export function isProviderNetworkFailure(
  providerError: string | null | undefined,
  providerSignature?: RegExp,
): boolean {
  return (providerError ?? "")
    .split(/\r?\n/)
    .some((line) =>
      !OTHER_SERVICE_RE.test(line) && (!providerSignature || providerSignature.test(line)) &&
      (NETWORK_ERROR_CODE_RE.test(line) || NETWORK_ERROR_TEXT_RE.test(line)));
}
