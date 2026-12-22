import pc from "picocolors";
import { parseAntigravityStdoutLine } from "../ui/parse-stdout.js";

export function printAntigravityStreamEvent(raw: string, _debug: boolean): void {
  const line = raw.trim();
  if (!line) return;
  for (const entry of parseAntigravityStdoutLine(line, "")) {
    switch (entry.kind) {
      case "assistant":
        process.stdout.write(pc.green(entry.text));
        break;
      case "thinking":
        process.stdout.write(pc.gray(entry.text));
        break;
      case "tool_call":
        console.log(pc.yellow(`\ntool_call: ${entry.name}`));
        console.log(pc.gray(JSON.stringify(entry.input, null, 2)));
        break;
      case "tool_result":
        console.log((entry.isError ? pc.red : pc.cyan)("tool_result"));
        if (entry.content) console.log(pc.gray(entry.content));
        break;
      case "stderr":
        console.log(pc.red(`\nerror: ${entry.text}`));
        break;
      case "system":
        console.log(pc.blue(`\nAntigravity ${entry.text}`));
        break;
      case "stdout":
        console.log(entry.text);
        break;
    }
  }
}
