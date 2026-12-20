function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function buildRemotePidLockAcquireScript(lockDirExpr: string, timeoutMessage: string): string[] {
  return [
    "attempts=0",
    "while :; do",
    `  mkdir -p ${lockDirExpr} 2>/dev/null || true`,
    `  if ( set -C; printf '%s\\n' "$$" > ${lockDirExpr}/pid ) 2>/dev/null; then break; fi`,
    "  holder_pid=\"\"",
    `  { read -r holder_pid < ${lockDirExpr}/pid; } 2>/dev/null || true`,
    "  if [ -n \"$holder_pid\" ] && ! kill -0 \"$holder_pid\" 2>/dev/null; then",
    `    if ( set -C; : > ${lockDirExpr}/"takeover.$holder_pid" ) 2>/dev/null; then`,
    "      current_pid=\"\"",
    `      { read -r current_pid < ${lockDirExpr}/pid; } 2>/dev/null || true`,
    "      if [ \"$current_pid\" = \"$holder_pid\" ] && ! kill -0 \"$holder_pid\" 2>/dev/null; then",
    `        printf '%s\\n' "$$" > ${lockDirExpr}/pid`,
    `        rm -f ${lockDirExpr}/takeover.*`,
    "        break",
    "      fi",
    `      rm -f ${lockDirExpr}/"takeover.$holder_pid"`,
    "    fi",
    "  fi",
    "  attempts=$((attempts + 1))",
    "  if [ \"$attempts\" -ge 600 ]; then",
    `    echo ${shellQuote(timeoutMessage)} >&2`,
    "    exit 1",
    "  fi",
    "  sleep 0.05",
    "done",
  ];
}

export function buildRemotePidLockCleanupScript(lockDirExpr: string, cleanupLines: string[]): string[] {
  return [
    "cleanup() {",
    ...cleanupLines.map((line) => `  ${line}`),
    `  rm -f ${lockDirExpr}/takeover.*`,
    `  rm -f ${lockDirExpr}/pid`,
    `  rmdir ${lockDirExpr} 2>/dev/null || true`,
    "}",
    "trap cleanup EXIT",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
  ];
}
