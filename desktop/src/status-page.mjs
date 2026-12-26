import { MAX_RESTART_ATTEMPTS } from "./restart-policy.mjs";

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// CSI (`ESC[` ... final byte, which covers SGR colours), OSC (`ESC]` ... BEL
// or ESC\), and the remaining two-character escapes.
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Removes terminal escape sequences, so a server log reads as plain text. */
export function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, "");
}

/**
 * Exit code for display. Windows reports some codes as unsigned 32-bit values
 * (4294967295 is -1), so they are shown signed. No code is "desconocido".
 */
export function formatExitCode(code) {
  if (typeof code !== "number" || !Number.isFinite(code)) return "desconocido";
  return String(code > 0x7fffffff && code <= 0xffffffff ? code - 0x1_0000_0000 : code);
}

/**
 * Builds the local page shown while the server is starting, stopping, or has
 * failed. It is loaded as a data URL, so it needs no file access and runs no
 * script. Escape sequences in `log` are removed for display only.
 */
export function statusPageUrl({ title, detail = "", log = "", busy = false }) {
  log = stripAnsi(log);
  const html = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>CorpForge</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: Canvas; color: CanvasText; font: 15px/1.5 "Segoe UI", system-ui, sans-serif; }
  main { width: min(760px, calc(100vw - 48px)); }
  h1 { font-size: 20px; font-weight: 600; margin: 0 0 8px; }
  p { margin: 0 0 16px; color: GrayText; }
  pre { margin: 0; padding: 12px; max-height: 50vh; overflow: auto; border: 1px solid GrayText; border-radius: 6px;
        font: 12px/1.45 Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
  .bar { height: 3px; margin-bottom: 20px; border-radius: 2px; overflow: hidden; background: color-mix(in srgb, CanvasText 15%, Canvas); }
  .bar::after { content: ""; display: block; width: 35%; height: 100%; background: Highlight; animation: slide 1.4s ease-in-out infinite; }
  @keyframes slide { from { margin-left: -35%; } to { margin-left: 100%; } }
  @media (prefers-reduced-motion: reduce) { .bar::after { animation: none; width: 100%; } }
</style>
</head>
<body>
<main>
  ${busy ? '<div class="bar"></div>' : ""}
  <h1>${escapeHtml(title)}</h1>
  ${detail ? `<p>${escapeHtml(detail)}</p>` : ""}
  ${log ? `<pre>${escapeHtml(log)}</pre>` : ""}
</main>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** Elapsed time for display: "45 s", "2 min 05 s". */
export function formatElapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")} s`;
}

const STARTING_PHASES = {
  loading:
    "Cargando el código del servidor. En el primer arranque el antivirus puede revisar cada fichero y tardar varios minutos.",
  starting: "Arrancando el servidor y la base de datos.",
};

/**
 * Text of the page shown while the server starts: what it is doing, how long
 * it has taken, and whether this is an automatic retry.
 */
export function startingPage({ phase = null, elapsedMs, retry = false, log = "" }) {
  const doing = STARTING_PHASES[phase] ?? "Lanzando el proceso del servidor.";
  return {
    title: retry ? "Reintentando el arranque de CorpForge…" : "Iniciando CorpForge…",
    detail:
      `${retry ? "El primer intento no avanzaba y se ha reiniciado. " : ""}${doing} ` +
      `Lleva ${formatElapsed(elapsedMs)}.`,
    log,
    busy: true,
  };
}

const MEMORY_SHORTAGE = {
  database: "El ordenador se ha quedado sin memoria y la base de datos se ha parado.",
  server: "El ordenador se ha quedado sin memoria y el servidor se ha parado.",
};

export function recoveryPage({ subject, cause, detail = "", attempt = 1, nextAttemptAt, log = "" }) {
  const time = new Date(nextAttemptAt).toLocaleTimeString("es-ES");
  const memory = cause === "memory";
  const happened = memory ? `${MEMORY_SHORTAGE[subject]} CorpForge volverá solo cuando haya memoria.` : detail;
  const next = memory
    ? `Próximo intento: ${time}.`
    : `CorpForge lo arrancará otra vez: intento ${attempt} de ${MAX_RESTART_ATTEMPTS}, a las ${time}.`;
  return {
    title: memory ? "CorpForge espera a que haya memoria" : "El servidor de CorpForge se ha detenido",
    detail: `${happened} ${next} Para no esperar, usa "Reiniciar servidor" en el icono de la bandeja.`,
    log,
    busy: true,
  };
}
