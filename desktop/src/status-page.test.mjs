import assert from "node:assert/strict";
import { test } from "node:test";
import { formatElapsed, formatExitCode, recoveryPage, startingPage, statusPageUrl, stripAnsi } from "./status-page.mjs";

const ESC = "\u001b";

function decode(url) {
  const prefix = "data:text/html;charset=utf-8,";
  assert.ok(url.startsWith(prefix));
  return decodeURIComponent(url.slice(prefix.length));
}

test("stripAnsi removes SGR colour sequences", () => {
  assert.equal(stripAnsi(`${ESC}[32mINFO${ESC}[39m: ready`), "INFO: ready");
  assert.equal(stripAnsi(`${ESC}[1;36mbold cyan${ESC}[0m`), "bold cyan");
  assert.equal(stripAnsi(`${ESC}[90m12:00${ESC}[m text`), "12:00 text");
  assert.equal(stripAnsi(`${ESC}[38;5;208morange${ESC}[0m`), "orange");
});

test("stripAnsi removes other ESC[ CSI sequences and OSC sequences", () => {
  assert.equal(stripAnsi(`${ESC}[2K${ESC}[1Gprogress`), "progress");
  assert.equal(stripAnsi(`${ESC}[?25lhidden cursor${ESC}[?25h`), "hidden cursor");
  assert.equal(stripAnsi(`${ESC}]0;title\u0007after`), "after");
  assert.equal(stripAnsi(`${ESC}]8;;https://x${ESC}\\link${ESC}]8;;${ESC}\\`), "link");
});

test("stripAnsi keeps plain text, line breaks and non-ASCII characters", () => {
  const text = "línea 1\r\nlínea 2\ttab — ok\n";
  assert.equal(stripAnsi(text), text);
  assert.equal(stripAnsi(""), "");
});

test("statusPageUrl shows a coloured log as plain, escaped text", () => {
  const html = decode(
    statusPageUrl({
      title: "El servidor de CorpForge se ha detenido",
      log: `${ESC}[32mINFO${ESC}[39m: <started>\n${ESC}[90m[db]${ESC}[39m ready`,
    }),
  );
  assert.ok(html.includes("<pre>INFO: &lt;started&gt;\n[db] ready</pre>"), html);
  assert.ok(!html.includes(ESC));
  assert.ok(!/\[(?:3\d|39|90)m/.test(html));
});

test("formatExitCode shows a signed code, or 'desconocido' when there is none", () => {
  assert.equal(formatExitCode(0), "0");
  assert.equal(formatExitCode(3), "3");
  assert.equal(formatExitCode(4294967295), "-1");
  assert.equal(formatExitCode(3221225786), "-1073741510");
  assert.equal(formatExitCode(-1), "-1");
  assert.equal(formatExitCode(null), "desconocido");
  assert.equal(formatExitCode(undefined), "desconocido");
});

test("formatElapsed shows seconds, then minutes and seconds", () => {
  assert.equal(formatElapsed(0), "0 s");
  assert.equal(formatElapsed(45_900), "45 s");
  assert.equal(formatElapsed(125_000), "2 min 05 s");
});

test("startingPage says what the server is doing and for how long", () => {
  const loading = startingPage({ phase: "loading", elapsedMs: 75_000 });
  assert.equal(loading.title, "Iniciando CorpForge…");
  assert.match(loading.detail, /Cargando el código del servidor/);
  assert.match(loading.detail, /Lleva 1 min 15 s\./);
  assert.equal(loading.busy, true);

  assert.match(startingPage({ elapsedMs: 0 }).detail, /Lanzando el proceso/);

  const retry = startingPage({ phase: "starting", elapsedMs: 3000, retry: true, log: "line" });
  assert.equal(retry.title, "Reintentando el arranque de CorpForge…");
  assert.match(retry.detail, /^El primer intento no avanzaba.*base de datos\. Lleva 3 s\.$/);
  assert.equal(retry.log, "line");
});

test("recoveryPage says what happened and when the next attempt is", () => {
  const nextAttemptAt = new Date(2026, 11, 24, 2, 31, 7).getTime();
  const memory = recoveryPage({ subject: "server", cause: "memory", detail: "", nextAttemptAt, log: "line" });
  assert.equal(memory.title, "CorpForge espera a que haya memoria");
  assert.match(memory.detail, /ordenador se ha quedado sin memoria/);
  assert.match(memory.detail, /Próximo intento: 2:31:07\./);
  assert.match(memory.detail, /"Reiniciar servidor"/);
  assert.equal(memory.log, "line");
  assert.equal(memory.busy, true);

  const database = recoveryPage({ subject: "database", cause: "memory", nextAttemptAt });
  assert.match(database.detail, /base de datos/);

  const other = recoveryPage({ subject: "server", cause: "other", detail: "Código 3.", attempt: 2, nextAttemptAt });
  assert.equal(other.title, "El servidor de CorpForge se ha detenido");
  assert.match(other.detail, /^Código 3\. .*intento 2 de 5.* 2:31:07/);
});
