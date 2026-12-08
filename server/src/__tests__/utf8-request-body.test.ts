import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { captureRawBody } from "../http/capture-raw-body.js";
import { errorHandler } from "../middleware/error-handler.js";

// Agents publish comments from a shell. On Windows, Git Bash converts the
// arguments of native programs to the ANSI code page, so `curl -d '<text>'`
// sends bytes that are not UTF-8. The server must never store them.
const TEXT = "¡Buenas! 👋 ¿En qué necesitas que trabaje?";

describe("UTF-8 request bodies", () => {
  const saved: string[] = [];
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json({ verify: captureRawBody }));
    app.post("/comments", (req, res) => {
      saved.push(req.body.body);
      res.status(201).json({ body: req.body.body });
    });
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    saved.length = 0;
  });

  function post(body: Buffer, contentType = "application/json") {
    return fetch(`${baseUrl}/comments`, {
      method: "POST",
      headers: { "content-type": contentType },
      body: new Uint8Array(body),
    });
  }

  it("rejects bytes that are not UTF-8 and says how to send them", async () => {
    const response = await post(Buffer.from('{"body":"¿En qué?"}', "latin1"));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("--data-binary @-"),
      details: { code: "invalid_utf8_body" },
    });
    expect(saved).toEqual([]);
  });

  it("accepts valid UTF-8, including a literal replacement character", async () => {
    const text = `${TEXT} �`;
    const response = await post(Buffer.from(JSON.stringify({ body: text })));

    expect(response.status).toBe(201);
    expect(saved).toEqual([text]);
  });

  // Some clients replace what they cannot encode with "?" before sending. The
  // bytes are then valid UTF-8, so only the shape of the text gives it away.
  // The samples are the bytes captured from Git Bash and Windows PowerShell 5.1.
  const CURL = "curl/8.8.0";
  const POWERSHELL = "Mozilla/5.0 (Windows NT; Windows NT 10.0; es-ES) WindowsPowerShell/5.1";

  function send(body: string, userAgent: string) {
    return fetch(`${baseUrl}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": userAgent },
      body,
    });
  }

  it.each([
    // Bytes recorded from a real agent: a UTF-8 console adds a BOM to the pipe.
    ["a UTF-8 console pipe, with its BOM", CURL, '\ufeff{"body":"el ni?o pidi? m?s caf? ?"}\r\n'],
    ["a BOM pipe with one final accent", CURL, '\ufeff{"body":"ya est?"}\r\n'],
    ["PowerShell pipe to curl", CURL, '{"body":"Est? listo: revisi?n del a?o ? ??"}\r\n'],
    ["PowerShell pipe to curl -d", CURL, '{"body":"Est? listo: revisi?n del a?o ? ??"}'],
    ["only emoji, from Git Bash", CURL, '{"body":"done ? ??"}'],
    ["only emoji, from Invoke-RestMethod", POWERSHELL, '{"body":"done ? ??"}'],
    ["one symbol", CURL, '{"body":"done ?"}'],
    ["one accent inside a word", CURL, '{"body":"canci?n"}'],
    ["an accent that ends a word", CURL, '{"body":"est? listo"}'],
    ["an accent before punctuation", CURL, '{"body":"ya est?."}'],
    ["a CRLF pipe with one final accent", CURL, '{"body":"ya est?"}\r\n'],
  ])("rejects text already replaced by %s", async (_name, userAgent, body) => {
    const response = await send(body, userAgent);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ details: { code: "lossy_request_body" } });
    expect(saved).toEqual([]);
  });

  it.each([
    ["a question", CURL, '{"body":"Are you ready? Yes."}'],
    ["a final question", CURL, '{"body":"What now?"}\n'],
    ["a URL with a query", CURL, '{"body":"See https://example.test/a?b=1 and /api/issues?status=todo"}'],
    ["code", CURL, '{"body":"Use `a?.b ?? c` and\\n```\\nx = y ? z : w\\n```"}'],
    ["a CRLF file without question marks", CURL, '{"body":"ready"}\r\n'],
    ["an escaped question mark", CURL, '{"body":"really \\u003f\\u003f"}\r\n'],
    ["real accents next to question marks", CURL, '{"body":"¿Qué ?? canci?n"}'],
    ["a client that sends Unicode correctly", "node", '{"body":"a ?? b"}'],
  ])("accepts %s", async (_name, userAgent, body) => {
    const response = await send(body, userAgent);

    expect(response.status).toBe(201);
    expect(saved).toEqual([JSON.parse(body).body]);
  });

  it("leaves other declared Unicode charsets to the parser", async () => {
    const response = await post(
      Buffer.from(JSON.stringify({ body: TEXT }), "utf16le"),
      "application/json; charset=utf-16le",
    );

    expect(response.status).toBe(201);
    expect(saved).toEqual([TEXT]);
  });

  function bash(script: string, env: Record<string, string> = {}) {
    return new Promise<string>((resolve, reject) => {
      const child = spawn("bash", ["-s"], { env: { ...process.env, ...env } });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("error", reject);
      child.on("close", () => resolve(output));
      child.stdin.end(`${script}\n`);
    });
  }

  const curl = `curl -sS -o /dev/null -H 'Content-Type: application/json'`;

  it("stores a comment sent through a quoted heredoc exactly as written", async () => {
    await bash(`${curl} --data-binary @- "$URL" <<'EOF'\n${JSON.stringify({ body: TEXT })}\nEOF`, {
      URL: `${baseUrl}/comments`,
    });

    expect(saved).toEqual([TEXT]);
  });

  it("stores a comment sent from a UTF-8 file exactly as written", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "crewforge-utf8-"));
    try {
      await fs.writeFile(path.join(directory, "body.json"), JSON.stringify({ body: TEXT }));
      await bash(`cd "$DIR" && ${curl} --data-binary @body.json "$URL"`, {
        DIR: directory.replaceAll("\\", "/"),
        URL: `${baseUrl}/comments`,
      });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }

    expect(saved).toEqual([TEXT]);
  });

  // A clean Windows PowerShell, as an agent gets it. The text is built from code
  // points so that no script file encoding takes part.
  function powershell(contentType: string) {
    const codes = [...TEXT].flatMap((char) => [...Array(char.length)].map((_, i) => char.charCodeAt(i)));
    const script = [
      `$text = -join [char[]]@(${codes.join(",")})`,
      `$body = @{ body = $text } | ConvertTo-Json -Compress`,
      `try { $null = Invoke-RestMethod -Method Post -Uri '${baseUrl}/comments' -ContentType '${contentType}' -Body $body } catch {}`,
    ].join("; ");
    return new Promise<void>((resolve, reject) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
      child.on("error", reject);
      child.on("close", () => resolve());
    });
  }

  it.runIf(process.platform === "win32")(
    "stores text sent by PowerShell the way the guidance says",
    async () => {
      await powershell("application/json; charset=utf-8");

      expect(saved).toEqual([TEXT]);
    },
  );

  it.runIf(process.platform === "win32")(
    "never stores damaged text sent by PowerShell without a charset",
    async () => {
      await powershell("application/json");

      expect(saved.filter((body) => body !== TEXT)).toEqual([]);
    },
  );

  // The silent loss itself, with the real programs: PowerShell 5.1 pipes to
  // native programs as ASCII.
  it.runIf(process.platform === "win32").each([
    ["--data-binary", ""],
    ["-d", ""],
    ["--data-binary", "[Console]::InputEncoding = [Text.Encoding]::UTF8"],
  ])(
    "never stores text piped by PowerShell to curl %s %s",
    async (option, setup) => {
      const codes = Array.from({ length: TEXT.length }, (_, i) => TEXT.charCodeAt(i)).join(",");
      const script = [
        ...(setup ? [setup] : []),
        `$body = @{ body = -join [char[]]@(${codes}) } | ConvertTo-Json -Compress`,
        `$body | curl.exe -s -o NUL -H 'Content-Type: application/json' ${option} '@-' '${baseUrl}/comments'`,
      ].join("; ");
      await new Promise<void>((resolve, reject) => {
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
        child.on("error", reject);
        child.on("close", () => resolve());
      });

      expect(saved.filter((body) => body !== TEXT)).toEqual([]);
    },
  );

  // Whether the argument survives depends on the machine's ANSI code page, so
  // the guarantee is only that a damaged comment is never stored.
  it.runIf(process.platform === "win32")(
    "never stores a damaged comment passed to curl as an argument from Git Bash",
    async () => {
      const output = await bash(`${curl} -w '%{http_code}' -d '${JSON.stringify({ body: TEXT })}' "$URL"`, {
        URL: `${baseUrl}/comments`,
      });

      if (output === "201") expect(saved).toEqual([TEXT]);
      else expect({ output, saved }).toEqual({ output: "400", saved: [] });
    },
  );
});
