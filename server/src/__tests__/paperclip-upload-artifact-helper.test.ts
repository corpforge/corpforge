import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Git Bash converts the arguments of native programs to the ANSI code page, so
// no text of an upload may reach curl or another program that way.
const HELPER_PATH = path.resolve("skills/paperclip/scripts/paperclip-upload-artifact.sh").replaceAll("\\", "/");
const TITLE = "Revisión del año ✅ 🚀";
const SUMMARY = "La canción del pingüino — ¿lista?";
const CHAT = "Aquí está el informe 👋";

describe("paperclip upload artifact helper", () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.().catch(() => undefined);
  });

  async function startServer() {
    const requests: Array<{ method: string; url: string; body: Buffer }> = [];
    const stored: unknown[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        requests.push({ method: req.method ?? "", url: req.url ?? "", body });
        const name = /filename="([^"]*)"/.exec(body.toString("utf8"))?.[1];
        const reply =
          req.method === "GET" ? stored
          : req.url?.endsWith("/attachments") ? { id: "att-1", contentPath: "/c/att-1", byteSize: 9, originalFilename: name }
          : req.url?.endsWith("/work-products") ? { id: "wp-1" }
          : { id: "comment-1" };
        if (req.method === "POST" && req.url?.endsWith("/attachments")) {
          const sha256 = createHash("sha256").update("contenido").digest("hex");
          stored.push({ ...(reply as object), originatingRunId: "test-run", sha256, contentType: "text/plain" });
        }
        res.writeHead(req.method === "GET" ? 200 : 201, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
  }

  function run(root: string, url: string, args: string) {
    // The arguments travel through a UTF-8 script, as an agent's command does.
    const command = `bash '${HELPER_PATH}' ${args}`;
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("bash", ["-s"], {
        cwd: root,
        env: {
          ...process.env,
          PAPERCLIP_API_URL: url,
          PAPERCLIP_API_KEY: "test-key",
          PAPERCLIP_RUN_ID: "test-run",
          PAPERCLIP_TASK_ID: "issue-1",
          PAPERCLIP_COMPANY_ID: "company-1",
          PAPERCLIP_HELPER_STATE_DIR: path.join(root, "state").replaceAll("\\", "/"),
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(`${command}\n`);
    });
  }

  it.each(["informe.txt", "informe-revisión del año.txt"])("uploads %s with its text intact", async (fileName) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-upload-helper-"));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, fileName), "contenido");
    const { url, requests } = await startServer();

    const result = await run(root, url, `'${fileName}' --title '${TITLE}' --summary '${SUMMARY}' --chat-comment '${CHAT}' --output json`);

    expect(result).toMatchObject({ code: 0, stderr: "" });
    const [upload, workProduct, comment] = requests.filter((request) => request.method === "POST");
    expect(upload?.body.toString("utf8")).toContain(`filename="${fileName}"`);
    expect(upload?.body.toString("utf8")).toContain("contenido");
    expect(JSON.parse(workProduct!.body.toString("utf8"))).toMatchObject({
      title: TITLE,
      summary: SUMMARY,
      metadata: { attachmentId: "att-1", byteSize: 9, originalFilename: fileName },
    });
    expect(JSON.parse(comment!.body.toString("utf8"))).toEqual({ body: CHAT, attachmentIds: ["att-1"] });
    expect(JSON.parse(result.stdout)).toMatchObject({ workProduct: { id: "wp-1" }, chatComment: { id: "comment-1" } });
  });

  // A Windows path has backslashes, and `sha256sum <path>` then starts its
  // output with "\", so the file never matched what was already uploaded.
  it("reuses the attachment when the same path is uploaded again", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-upload-helper-"));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, process.platform === "win32" ? "informe.txt" : "back\slash.txt");
    await fs.writeFile(file, "contenido");
    const { url, requests } = await startServer();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await run(root, url, `'${file}' --no-work-product --output json`)).toMatchObject({ code: 0, stderr: "" });
    }

    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });
});
