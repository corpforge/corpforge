import fs from "node:fs";
import path from "node:path";
import { PAPERCLIP_API_BODY_RULE } from "@paperclipai/adapter-utils/server-utils";
import { describe, expect, it } from "vitest";

// Everything shipped to agents teaches them how to call the API. On Windows a
// body passed as a command-line argument, or piped by PowerShell, arrives
// damaged, so no shipped example or helper may do either.
const SHIPPED = ["skills", "packages/skills-catalog/catalog", "packages/adapter-utils/src", "packages/adapters"];
const SKIPPED = /(^|\/)(node_modules|dist|__tests__)(\/|$)|\.test\.[a-z]+$/;

function shippedFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = `${directory}/${entry.name}`;
    if (SKIPPED.test(file)) return [];
    if (entry.isDirectory()) return shippedFiles(file);
    return /\.(md|sh|ts|py|mjs)$/.test(file) ? [file] : [];
  });
}

// A constant empty object cannot be damaged.
const EMPTY_BODY = /(?:-d|--data(?:-binary)?)[ =]+'\{\}'/g;
/** Body options whose value is not read from stdin or a file (`@...`). */
const INLINE_BODY = /(?:^|\s)(?:-d|--data(?:-raw|-ascii|-binary|-urlencode)?|--json)[ =]+(?!\\?["']?@)(?=\\?["'$])/;

function inlineBodyCommands(source: string): string[] {
  // Join shell line continuations so one curl command is one line.
  return source
    .replace(/\\\r?\n\s*/g, " ")
    .split(/\r?\n/)
    .filter((line) => /\bcurl(\.exe)?\b/.test(line) && !line.includes("Do not use `curl"))
    .filter((line) => INLINE_BODY.test(line.replace(EMPTY_BODY, "")));
}

describe("shipped request body guidance", () => {
  it.each([
    `curl -X POST "$URL" -d '{"body":"hola"}'`,
    `curl -X POST "$URL" \\\n  --data "{\\"body\\":\\"$TEXT\\"}"`,
    `curl --data-binary "$payload" "$URL"`,
    `curl.exe --json '{"body":"hola"}' $url`,
  ])("detects an inline body in %j", (command) => {
    expect(inlineBodyCommands(command)).toHaveLength(1);
  });

  it.each([
    `curl --data-binary @- "$URL" <<'EOF'`,
    `curl --data-binary @body.json "$URL"`,
    `curl --data-binary "@$file" "$URL"`,
    `curl -sS -D headers.txt "$URL"`,
    `curl -X POST "$URL" -d '{}'`,
  ])("accepts %j", (command) => {
    expect(inlineBodyCommands(command)).toEqual([]);
  });

  it("never passes a request body to curl as an argument", () => {
    const files = SHIPPED.flatMap((directory) => shippedFiles(directory));
    expect(files).toContain("skills/paperclip/SKILL.md");

    const offenders = files.flatMap((file) =>
      inlineBodyCommands(fs.readFileSync(path.resolve(file), "utf8")).map((line) => `${file}: ${line.trim()}`),
    );

    expect(offenders).toEqual([]);
  });

  // Windows PowerShell 5.1 pipes text to native programs as ASCII: every accent
  // becomes "?", which is valid UTF-8, so the server can only reject the shapes it recognizes.
  it.each([
    ["the adapter prompt rule", () => PAPERCLIP_API_BODY_RULE],
    ["the paperclip skill", () => fs.readFileSync("skills/paperclip/SKILL.md", "utf8")],
  ])("tells PowerShell agents how to send text in %s", (_name, read) => {
    const guidance = read();

    expect(guidance).toMatch(/PowerShell[^\n]*never pipe/i);
    expect(guidance).toContain("application/json; charset=utf-8");
  });
});
