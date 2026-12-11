import pc from "picocolors";
import { parseKiroStdoutLine } from "../ui/parse-stdout.js";

export function printKiroStreamEvent(raw: string, _debug: boolean): void {
  const line = raw.trim();
  if (!line) return;
  for (const entry of parseKiroStdoutLine(line, "")) {
    switch (entry.kind) {
      case "assistant":
        // Token-sized chunks: write them without a newline each.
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
        console.log(pc.blue(`\nKiro ${entry.text}`));
        break;
      case "stdout":
        console.log(entry.text);
        break;
    }
  }
}
