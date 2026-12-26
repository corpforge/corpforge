import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Menu, Tray, nativeImage, shell } from "electron";
import { resolveDesktopConfig } from "./config.mjs";
import { handleLaunch, secondInstanceAction } from "./launch.mjs";
import { createRestartPolicy } from "./restart-policy.mjs";
import { createServerSupervisor, STARTUP_STALLED } from "./server-supervisor.mjs";
import { formatExitCode, recoveryPage, startingPage, statusPageUrl } from "./status-page.mjs";
import { createUpdater } from "./updater.mjs";

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.join(srcDir, "..");
const LOG_TAIL_CHARS = 6000;
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
// The starting page is redrawn this often, to show the elapsed time.
const STARTING_REFRESH_MS = 5000;
const STARTING_LOG_CHARS = 1500;
// A start that stalls is retried this many times before the app gives up: a
// second start usually finds the server files already scanned by the antivirus.
const STALLED_START_RETRIES = 1;
const DATABASE_WAIT_PAGE_MIN_MS = 5000;

app.setName("CorpForge Desktop");
if (process.platform === "win32") app.setAppUserModelId("ai.corpforge.desktop");

const config = resolveDesktopConfig({
  env: process.env,
  desktopDir,
  packaged: app.isPackaged
    ? {
        runtimeDir: path.join(process.resourcesPath, "runtime"),
        userDataDir: app.getPath("userData"),
        execPath: process.execPath,
      }
    : null,
});

let mainWindow = null;
let tray = null;
let supervisor = null;
let serverUrl = null;
let serverOwned = false;
// False when the app attached to a server that serves no board UI (API-only).
let serverUi = false;
let logStream = null;
let logTail = "";
let quitting = false;
let installing = false;
let databasePid = null;
let trayHintShown = false;
let updater = null;
let updateNoticeVersion = null;
let startId = 0;
let resumeUrl = null;
let showingDatabaseWait = false;

const restartPolicy = createRestartPolicy({
  restart: () => void startServer(),
  onWaiting: ({ cause, detail, attempt, nextAttemptAt }) => {
    appendLog(`[desktop] next server start at ${new Date(nextAttemptAt).toISOString()} (cause ${cause}, attempt ${attempt})\n`);
    showStatus(recoveryPage({ subject: "server", cause, detail, attempt, nextAttemptAt, log: logTail }));
  },
  onGaveUp: ({ detail, attempts }) => {
    showStatus({
      title: attempts > 0 ? "El servidor de CorpForge se ha detenido" : "No se pudo iniciar CorpForge",
      detail: attempts > 0
        ? `${detail} No ha vuelto tras ${attempts} intentos. Usa "Reiniciar servidor" en el icono de la bandeja.`
        : detail,
      log: logTail,
    });
    showWindow();
  },
});

function cancelRestart() {
  restartPolicy.cancel();
  startId += 1;
}

function appendLog(text) {
  logTail = (logTail + text).slice(-LOG_TAIL_CHARS);
  logStream?.write(text);
}

function openLogStream() {
  const logDir = path.join(app.getPath("userData"), "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "server.log");
  try {
    if (fs.statSync(logFile).size > LOG_ROTATE_BYTES) fs.renameSync(logFile, `${logFile}.1`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  logStream = fs.createWriteStream(logFile, { flags: "a" });
  return logFile;
}

function loginItemOptions() {
  // Unpackaged, the executable is Electron itself and needs the app path.
  return app.isPackaged
    ? { args: ["--hidden"] }
    : { path: process.execPath, args: [app.getAppPath(), "--hidden"] };
}

function isSameOrigin(url) {
  try {
    return serverUrl !== null && new URL(url).origin === new URL(serverUrl).origin;
  } catch {
    return false;
  }
}

function openExternally(url) {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
}

function showStatus(page) {
  if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(statusPageUrl(page));
}

function rememberPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const url = mainWindow.webContents.getURL();
  if (isSameOrigin(url)) resumeUrl = url;
}

function noUiPage() {
  return {
    title: "El servidor encontrado no muestra la interfaz",
    detail:
      `Hay un servidor de CorpForge en ${serverUrl}, pero funciona solo como API: no tiene la interfaz compilada ` +
      "ni el middleware de Vite. La app se ha conectado a él y no lo detendrá al salir. " +
      'Opciones: detén ese servidor y usa "Reiniciar servidor" en el icono de la bandeja para que la app arranque el ' +
      'suyo; arráncalo de nuevo con la interfaz (por ejemplo, con "pnpm dev"); o usa "Abrir la API en el navegador".',
  };
}

/** Loads the server UI, or explains why there is none to load. */
function loadServer() {
  if (!mainWindow || mainWindow.isDestroyed() || !serverUrl) return Promise.resolve();
  if (!serverUi) {
    showStatus(noUiPage());
    return Promise.resolve();
  }
  const url = resumeUrl && isSameOrigin(resumeUrl) ? resumeUrl : serverUrl;
  resumeUrl = null;
  return mainWindow.loadURL(url);
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: "CorpForge",
    icon: config.iconPath ?? undefined,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSameOrigin(url)) return { action: "allow" };
    openExternally(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isSameOrigin(url) || url.startsWith("data:")) return;
    event.preventDefault();
    openExternally(url);
  });

  // Closing the window keeps the server (and the agents it runs) alive in the
  // tray. Only "Salir" stops it.
  mainWindow.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
    if (!trayHintShown && tray && process.platform === "win32") {
      trayHintShown = true;
      tray.displayBalloon({
        title: "CorpForge sigue en marcha",
        content: "Los agentes continúan trabajando. Usa el icono de la bandeja para abrir o salir.",
      });
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  void loadServer();
}

function updateMenuItems() {
  const item = updater?.trayItem();
  if (!item) return [];
  return [
    {
      label: item.label,
      enabled: item.enabled,
      click: () => (item.action === "install" ? void updater.installNow() : void updater.checkNow()),
    },
  ];
}

function noticeUpdateReady(version) {
  if (updateNoticeVersion === version || !tray || process.platform !== "win32") return;
  updateNoticeVersion = version;
  tray.displayBalloon({
    title: `CorpForge ${version} está listo`,
    content: 'Elige "Reiniciar para actualizar" en el icono de la bandeja, o se instalará al salir.',
  });
}

async function startUpdater() {
  if (!config.autoUpdate.enabled) return;
  try {
    // Loaded only when updates are on, so a run from a checkout never needs it.
    const { default: electronUpdater } = await import("electron-updater");
    updater = createUpdater({
      autoUpdater: electronUpdater.autoUpdater,
      enabled: true,
      feedUrl: config.autoUpdate.feedUrl,
      log: (line) => appendLog(`${line}\n`),
      // Stop the server in an orderly way first, so the installer does not cut
      // running agents or the embedded database.
      prepareToInstall: async () => {
        installing = true;
        cancelRestart();
        await supervisor?.stop();
      },
      onChange: (state) => {
        if (state.status === "error") installing = false;
        refreshTray();
        if (state.status === "downloaded") noticeUpdateReady(state.version);
      },
    });
    updater.start();
    refreshTray();
  } catch (error) {
    appendLog(`[desktop] auto update is not available: ${error?.message ?? error}\n`);
  }
}

function buildTrayMenu() {
  const loginItem = app.getLoginItemSettings(loginItemOptions());
  return Menu.buildFromTemplate([
    { label: "Abrir CorpForge", click: showWindow },
    {
      label: serverUi || serverUrl === null ? "Abrir en el navegador" : "Abrir la API en el navegador",
      enabled: serverUrl !== null,
      click: () => serverUrl && openExternally(serverUi ? serverUrl : `${serverUrl}/api/health`),
    },
    { type: "separator" },
    {
      label: "Reiniciar servidor",
      // Without a UI, restarting probes again: if that server was stopped, the
      // app starts its own.
      enabled: serverOwned || serverUrl === null || !serverUi,
      click: () => void restartServer(),
    },
    {
      label: "Iniciar con Windows",
      type: "checkbox",
      checked: loginItem.openAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ ...loginItemOptions(), openAtLogin: item.checked });
        refreshTray();
      },
    },
    ...updateMenuItems(),
    { type: "separator" },
    { label: "Salir", click: () => app.quit() },
  ]);
}

function refreshTray() {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
  tray.setToolTip(
    serverUrl
      ? `CorpForge — ${serverUrl}${serverOwned ? "" : " (servidor externo)"}${serverUi ? "" : " (sin interfaz)"}`
      : "CorpForge — sin servidor",
  );
}

function createTray() {
  const image = config.iconPath
    ? nativeImage.createFromPath(config.iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty();
  tray = new Tray(image);
  tray.on("click", showWindow);
  refreshTray();
}

function handleDatabaseStatus(status) {
  if (status.state === "waiting_for_memory") {
    if (!showingDatabaseWait && status.nextAttemptAt - Date.now() < DATABASE_WAIT_PAGE_MIN_MS) return;
    if (!showingDatabaseWait) rememberPage();
    showingDatabaseWait = true;
    showStatus(recoveryPage({ subject: "database", cause: "memory", nextAttemptAt: status.nextAttemptAt, log: logTail }));
  } else if (status.state === "recovered" && showingDatabaseWait) {
    showingDatabaseWait = false;
    void loadServer();
  }
}

async function startServer({ retry = 0 } = {}) {
  if (quitting || installing) return;
  startId += 1;
  const id = startId;
  showingDatabaseWait = false;
  serverUrl = null;
  serverOwned = false;
  serverUi = false;
  refreshTray();

  const startedAt = Date.now();
  let phase = null;
  const showStarting = () => {
    // Quitting shows its own page; do not draw over it.
    if (quitting || id !== startId) return;
    showStatus(
      startingPage({ phase, elapsedMs: Date.now() - startedAt, retry: retry > 0, log: logTail.slice(-STARTING_LOG_CHARS) }),
    );
  };
  showStarting();
  const startingRefresh = setInterval(showStarting, STARTING_REFRESH_MS);

  supervisor = createServerSupervisor({
    config,
    hostScript: path.join(srcDir, "server-host.mjs"),
    onLog: appendLog,
    onProgress: (progress) => {
      phase = progress.phase;
      appendLog(`[desktop] server start phase: ${phase} after ${Math.round((Date.now() - startedAt) / 1000)}s\n`);
      showStarting();
    },
    previousDatabasePid: databasePid,
    onDatabaseProcess: (pid) => {
      databasePid = pid;
    },
    onDatabaseStatus: (status) => {
      if (id === startId && serverUrl !== null) handleDatabaseStatus(status);
    },
    onUnexpectedExit: ({ code, signal, cause, databaseError }) => {
      if (id !== startId) return;
      appendLog(`[desktop] server exited unexpectedly (code ${formatExitCode(code)}, signal ${signal ?? "none"}, cause ${cause})\n`);
      rememberPage();
      serverUrl = null;
      serverOwned = false;
      serverUi = false;
      refreshTray();
      const exit = `Salió de forma inesperada (código ${formatExitCode(code)}, señal ${signal ?? "ninguna"}).`;
      restartPolicy.serverExited({ cause, detail: databaseError ? `${exit} ${databaseError}` : exit });
    },
  });

  let result;
  try {
    result = await supervisor.start();
  } catch (error) {
    clearInterval(startingRefresh);
    if (id !== startId) return;
    appendLog(`[desktop] server start failed: ${error?.message ?? error}\n`);
    if (error?.code === STARTUP_STALLED && retry < STALLED_START_RETRIES && !restartPolicy.isRecovering()) {
      appendLog("[desktop] retrying the server start\n");
      return startServer({ retry: retry + 1 });
    }
    refreshTray();
    restartPolicy.startFailed({ cause: error?.failureCause ?? "other", detail: error?.message ?? String(error) });
    return;
  }
  clearInterval(startingRefresh);
  if (id !== startId) return;
  restartPolicy.started();
  serverUrl = result.url;
  serverOwned = result.owned;
  serverUi = result.ui;
  appendLog(
    `[desktop] ${result.owned ? "started" : "attached to"} server at ${result.url}${result.ui ? "" : " (no UI at /)"}\n`,
  );
  refreshTray();
  await loadServer();
}

async function restartServer() {
  if (quitting || installing) return;
  cancelRestart();
  const id = startId;
  showStatus({ title: "Reiniciando el servidor…", busy: true });
  await supervisor?.stop();
  if (id !== startId) return;
  await startServer();
}

function startApp({ hidden }) {
  // Launching the app again focuses the running one; `--quit` asks it to shut
  // down instead, which gives scripts a way to stop the server cleanly.
  app.on("second-instance", (_event, argv) => {
    if (secondInstanceAction(argv) === "quit") app.quit();
    else showWindow();
  });

  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    cancelRestart();
    if (!supervisor?.isOwned()) {
      void supervisor?.stop();
      return;
    }
    // Hold the quit until the server has finished its orderly shutdown, so
    // running agents and the embedded database are closed cleanly.
    event.preventDefault();
    showStatus({
      title: "Cerrando CorpForge…",
      detail: "Deteniendo el servidor de forma ordenada.",
      busy: true,
    });
    void supervisor.stop().finally(() => {
      const stream = logStream;
      logStream = null;
      stream?.end();
      // Quit again rather than `app.exit`: `quitting` is set, so before-quit lets
      // this pass through, and the "quit" event fires. That event is where
      // electron-updater installs a downloaded update when the app closes.
      app.quit();
    });
  });

  // The window being hidden to the tray must not end the app.
  app.on("window-all-closed", () => {});

  // Not a top-level await: Electron holds back `ready` until this module has
  // finished loading, so awaiting it here would never resolve.
  void app.whenReady().then(async () => {
    const logFile = openLogStream();
    appendLog(`[desktop] repo ${config.repoRoot}, mode ${config.serverMode ?? "none"}, log ${logFile}
`);
    createTray();
    createWindow();
    if (!hidden) showWindow();
    await startServer();
    await startUpdater();
  });
}

handleLaunch({
  argv: process.argv,
  packaged: app.isPackaged,
  requestLock: () => app.requestSingleInstanceLock(),
  quit: () => app.quit(),
  exit: (code) => app.exit(code),
  start: startApp,
  log: (text) => process.stderr.write(text),
});
