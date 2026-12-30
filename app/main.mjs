/**
 * 一线 · 注意力条 — independent floating desktop window.
 *
 * The window is a frameless, transparent, always-on-top Electron BrowserWindow.
 * It loads the local UI from the loopback backend, which is auto-started and
 * kept separate from DeepSeek Harness.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { DATA_DIR, ensureBackend, stopBackend } from "../backend/runtime.mjs";

// Electron 43's CJS entrypoint does not expose named ESM exports; require it
// through Node's CJS bridge so we get the real main-process module.
const requireFromMain = createRequire(import.meta.url);
const { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, screen, shell, Tray } = requireFromMain("electron");
const QUICK_KEY = "Ctrl+Alt+K";
let quickRegistered = false;

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const WINDOW_STATE_FILE = path.join(DATA_DIR, "window.json");
const TRAY_ICON = path.join(APP_DIR, "assets", "tray.png");
const WINDOW_WIDTH = 640;
const MIN_WIDTH = 390;
const MAX_WIDTH = 1200;
const MIN_HEIGHT = 60;
const DEFAULT_ALWAYS_ON_TOP = true;

let mainWindow = null;
let tray = null;
let backend = null;
let quitting = false;
let shownOnce = false;
let windowState = { x: null, y: null, alwaysOnTop: DEFAULT_ALWAYS_ON_TOP };
let saveBoundsTimer = null;
let fallbackShowTimer = null;
let dragTimer = null;
let dragOffset = null;

function log(...args) {
  // Detached Electron has no console by default; keep a small log for support.
  try {
    fs.appendFileSync(path.join(DATA_DIR, "window.log"), new Date().toISOString() + " " + args.map(String).join(" ") + "\n");
  } catch (error) { /* logging must not break the app */ }
}

function traceDrag(...args) {
  if (process.env.ATTENTION_BAR_TRACE_DRAG === "1") log("[drag]", ...args);
}

function readWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, "utf8"));
    return {
      x: Number.isFinite(raw.x) ? Math.round(raw.x) : null,
      y: Number.isFinite(raw.y) ? Math.round(raw.y) : null,
      width: Number.isFinite(raw.width) ? Math.round(raw.width) : WINDOW_WIDTH,
      alwaysOnTop: typeof raw.alwaysOnTop === "boolean" ? raw.alwaysOnTop : DEFAULT_ALWAYS_ON_TOP
    };
  } catch (error) {
    return { x: null, y: null, alwaysOnTop: DEFAULT_ALWAYS_ON_TOP };
  }
}

function writeWindowState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const temp = WINDOW_STATE_FILE + "." + process.pid + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(windowState, null, 2) + "\n", "utf8");
    fs.renameSync(temp, WINDOW_STATE_FILE);
  } catch (error) {
    log("could not save window state:", error.message);
  }
}

function scheduleSaveWindowState() {
  if (saveBoundsTimer !== null) clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(function () {
    saveBoundsTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const bounds = mainWindow.getBounds();
    windowState.x = Math.round(bounds.x);
    windowState.y = Math.round(bounds.y);
    windowState.width = bounds.width;
    writeWindowState();
  }, 180);
}

function fitWidth(width, area) {
  return Math.min(Math.max(MIN_WIDTH, Math.round(width)), MAX_WIDTH, area.width);
}

function initialBounds() {
  const primary = screen.getPrimaryDisplay().workArea;
  const preferred = windowState.width || WINDOW_WIDTH;
  const defaultX = primary.x + Math.round((primary.width - fitWidth(preferred, primary)) / 2);
  const defaultY = primary.y + 56;
  let x = windowState.x === null ? defaultX : windowState.x;
  let y = windowState.y === null ? defaultY : windowState.y;

  // If the old position is off every display (monitor changed), reset to the
  // primary display. Otherwise keep the user's chosen spot.
  const displays = screen.getAllDisplays();
  const visible = displays.find(function (display) {
    const area = display.workArea;
    return x + preferred > area.x + 120 && x < area.x + area.width - 120 && y + 50 > area.y && y < area.y + area.height - 50;
  });
  if (!visible) {
    x = defaultX;
    y = defaultY;
  }
  const area = visible?.workArea || primary;
  const width = fitWidth(preferred, area);
  x = Math.max(area.x, Math.min(x, area.x + area.width - width));
  return { x: Math.round(x), y: Math.round(y), width, height: MIN_HEIGHT };
}

function clampHeight(height) {
  const bounds = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null;
  let available = 800;
  try {
    available = bounds ? screen.getDisplayMatching(bounds).workArea.height - 20 : screen.getPrimaryDisplay().workArea.height - 20;
  } catch (error) { /* use default */ }
  return Math.max(MIN_HEIGHT, Math.min(Math.round(Number(height) || 0), Math.max(240, available)));
}

function resizeWindowTo(height) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const current = mainWindow.getBounds();
  const nextHeight = clampHeight(height);
  let nextY = current.y;
  let area = null;
  try { area = screen.getDisplayMatching(current).workArea; } catch (error) { /* ignore */ }
  if (area && nextY + nextHeight > area.y + area.height - 8) {
    nextY = Math.max(area.y + 8, area.y + area.height - 8 - nextHeight);
  }
  const next = { ...current, y: Math.round(nextY), height: nextHeight };
  if (next.x !== current.x || next.y !== current.y || next.width !== current.width || next.height !== current.height) {
    mainWindow.setBounds(next, false);
  }
  if (!shownOnce) {
    shownOnce = true;
    if (fallbackShowTimer !== null) { clearTimeout(fallbackShowTimer); fallbackShowTimer = null; }
    mainWindow.showInactive();
  }
}

/**
 * Long-press window dragging. The renderer waits for the hold threshold and
 * then asks us to follow the real system cursor; this is more reliable than
 * pointer deltas when the window itself is moving under the pointer.
 */
function startDragPolling() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  stopDragPolling(false);
  const cursor = screen.getCursorScreenPoint();
  const bounds = mainWindow.getBounds();
  dragOffset = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };
  traceDrag("start", JSON.stringify(dragOffset));
  dragTimer = setInterval(function () {
    if (!mainWindow || mainWindow.isDestroyed()) {
      stopDragPolling(false);
      return;
    }
    const point = screen.getCursorScreenPoint();
    mainWindow.setPosition(Math.round(point.x - dragOffset.x), Math.round(point.y - dragOffset.y), false);
  }, 16);
}

function stopDragPolling(save = true) {
  if (dragTimer !== null) {
    clearInterval(dragTimer);
    dragTimer = null;
    if (save) {
      traceDrag("stop");
      scheduleSaveWindowState();
    }
  }
  dragOffset = null;
}

function setAlwaysOnTop(value, persist) {
  windowState.alwaysOnTop = Boolean(value);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(windowState.alwaysOnTop, "floating");
  if (persist !== false) writeWindowState();
  rebuildTrayMenu();
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function hideWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
}

function openQuick() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const fromTray = !mainWindow.isVisible();
  showWindow();
  const contents = mainWindow.webContents;
  const send = () => contents.send("attention:quick", fromTray);
  if (contents.isLoadingMainFrame()) contents.once("did-finish-load", send);
  else send();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: "显示注意力条", click: showWindow },
    { label: "搜索与速记    " + (quickRegistered ? QUICK_KEY : "全局快捷键不可用"), click: openQuick },
    {
      label: "窗口置顶",
      type: "checkbox",
      checked: Boolean(windowState.alwaysOnTop),
      click: function (item) { setAlwaysOnTop(item.checked); }
    },
    { type: "separator" },
    {
      label: "在浏览器打开本地后端",
      click: function () { if (backend && backend.baseUrl) void shell.openExternal(backend.baseUrl); }
    },
    { type: "separator" },
    { label: "退出界面（后台继续运行）", click: function () { quitting = true; app.quit(); } },
    {
      label: "停止后端并退出",
      click: async function () {
        try { await stopBackend(); } catch (error) { log("stopBackend failed:", error.message); }
        quitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  try {
    let image = nativeImage.createFromPath(TRAY_ICON);
    if (image.isEmpty()) throw new Error("tray icon is empty");
    image = image.resize({ width: 16, height: 16 });
    tray = new Tray(image);
    tray.setToolTip("一线 · 注意力条");
    tray.on("click", showWindow);
    tray.on("double-click", showWindow);
    rebuildTrayMenu();
    log("tray ready");
  } catch (error) {
    log("tray setup failed:", error.message);
    tray = null;
  }
}

function createWindow() {
  const bounds = initialBounds();
  mainWindow = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: Boolean(windowState.alwaysOnTop),
    title: "一线 · 注意力条",
    icon: path.join(APP_DIR, "assets", "icon.png"),
    webPreferences: {
      preload: path.join(APP_DIR, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.setAlwaysOnTop(Boolean(windowState.alwaysOnTop), "floating");
  log("window created", JSON.stringify(bounds), "alwaysOnTop=" + Boolean(windowState.alwaysOnTop));
  mainWindow.webContents.setWindowOpenHandler(function () { return { action: "deny" }; });
  mainWindow.webContents.on("will-navigate", function (event, url) {
    if (!backend || !url.startsWith(backend.baseUrl)) event.preventDefault();
  });
  mainWindow.webContents.on("did-fail-load", function (event, code, description) {
    log("page load failed:", code, description);
  });
  mainWindow.on("move", scheduleSaveWindowState);
  mainWindow.on("blur", function () { stopDragPolling(); });
  mainWindow.on("hide", function () { stopDragPolling(false); });
  mainWindow.on("close", function (event) {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on("closed", function () { mainWindow = null; });

  fallbackShowTimer = setTimeout(function () {
    fallbackShowTimer = null;
    if (mainWindow && !mainWindow.isDestroyed() && !shownOnce) {
      shownOnce = true;
      mainWindow.showInactive();
    }
  }, 3500);

  void mainWindow.loadURL(backend.baseUrl + "/");
}

ipcMain.on("attention:resize", function (event, height) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  resizeWindowTo(height);
});

ipcMain.on("attention:width", (event, requested) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || !Number.isFinite(requested)) return;
  const bounds = mainWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const width = fitWidth(requested, area);
  const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
  if (bounds.width === width && bounds.x === x) return;
  mainWindow.setBounds({ ...bounds, x, width }, false);
  scheduleSaveWindowState();
});

ipcMain.on("attention:hide", function (event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  mainWindow.hide();
});

ipcMain.on("attention:drag-start", function (event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  startDragPolling();
});

ipcMain.on("attention:drag-end", function (event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  stopDragPolling();
});

const gotSingleInstance = app.requestSingleInstanceLock();
if (!gotSingleInstance) {
  app.quit();
} else {
  app.on("second-instance", function () { showWindow(); });
  app.whenReady().then(async function () {
    app.setAppUserModelId("local.attention-bar.desktop");
    Menu.setApplicationMenu(null);
    windowState = readWindowState();
    try {
      backend = await ensureBackend();
    } catch (error) {
      dialog.showErrorBox(
        "一线 · 注意力条",
        "无法启动本机后端。\n\n" + (error && error.message ? error.message : String(error)) + "\n\n数据目录：" + DATA_DIR
      );
      app.quit();
      return;
    }
    createWindow();
    try {
      quickRegistered = globalShortcut.register(QUICK_KEY, openQuick);
    } catch (error) {
      log("shortcut registration failed", error.message);
    }
    log(QUICK_KEY, quickRegistered ? "registered" : "unavailable");
    mainWindow.webContents.on("did-finish-load", () => {
      mainWindow.webContents.send("attention:shortcut-status", quickRegistered);
    });
    createTray();
  }).catch(function (error) {
    log("startup failed:", error && error.stack || error);
    try { dialog.showErrorBox("一线 · 注意力条", "启动失败：" + (error && error.message ? error.message : String(error))); } catch (ignored) {}
    app.quit();
  });
}

app.on("before-quit", function () {
  quitting = true;
  if (quickRegistered) globalShortcut.unregister(QUICK_KEY);
  stopDragPolling();
  if (saveBoundsTimer !== null) {
    clearTimeout(saveBoundsTimer);
    saveBoundsTimer = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    const bounds = mainWindow.getBounds();
    windowState.x = Math.round(bounds.x);
    windowState.y = Math.round(bounds.y);
    windowState.width = bounds.width;
  }
  writeWindowState();
  if (fallbackShowTimer !== null) clearTimeout(fallbackShowTimer);
});

app.on("window-all-closed", function () {
  // Keep the tray/backend alive; explicit tray menu items quit the UI.
});
