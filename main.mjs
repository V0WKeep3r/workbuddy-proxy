/**
 * WorkBuddyProxy — Electron 主进程
 *
 * 已知坑（上一轮调试确认过，勿回退）：
 *   1. ESM 主进程没有 __dirname，必须用 import.meta（fileURLToPath）
 *   2. GUI 主进程 stdout 不接控制台，日志必须落盘（DATA_DIR/logs/main.log）
 *   3. 本机 shell 可能带 ELECTRON_RUN_AS_NODE=1（WorkBuddy 泄漏），
 *      开发调试启动需 env -u ELECTRON_RUN_AS_NODE；打包后的 exe 不受影响
 */

import { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell } from "electron";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;

// 单实例
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

// ---------------------------------------------------------------------------
// 数据目录 / 日志（从模块加载第一刻就落盘，任何早期崩溃都能留痕）
// ---------------------------------------------------------------------------
// 固定使用项目自己的数据目录，避免与其它同名 WorkBuddyProxy 应用（其 userData
// 目录里可能已有 config.json / sqlite）互相覆盖。
const DATA_DIR = process.env.WBWB_DATA_DIR || path.join(app.getPath("appData"), "workbuddy-proxy-app");
try {
  app.setPath("userData", DATA_DIR);
} catch { /* 极端情况下退回默认目录 */ }
const LOG_DIR = path.join(DATA_DIR, "logs");
fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, "main.log");

const LOG_KEEP = 500;
const logBuffer = [];
let logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });

function pushLog(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  logBuffer.push(stamped);
  if (logBuffer.length > LOG_KEEP) logBuffer.shift();
  logStream.write(stamped + "\n");
  for (const win of BrowserWindow.getAllWindows()) {
    try { win.webContents.send("proxy-log", stamped); } catch {}
  }
}

process.on("uncaughtException", (e) => pushLog(`UNCAUGHT: ${e.stack || e}`));
process.on("unhandledRejection", (e) => pushLog(`UNHANDLED: ${(e && e.stack) || e}`));

pushLog(`app boot | isDev=${isDev} | DATA_DIR=${DATA_DIR} | APP_ROOT=${APP_ROOT}`);

// ---------------------------------------------------------------------------
// 配置持久化
// ---------------------------------------------------------------------------
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const DEFAULT_CONFIG = {
  port: 8790,
  apiKey: "",
  mainModel: "deepseek-v4-pro",
  smallModel: "deepseek-v4.1-flash",
  defaultEffort: "low",
  accountId: "",
  autoStart: true,
  autoLaunch: true,
};

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return { ...DEFAULT_CONFIG, ...raw };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
  pushLog(`config saved -> ${CONFIG_FILE}`);
}

let config = loadConfig();

// ---------------------------------------------------------------------------
// 代理内核管理（可启停、热重启）
// ---------------------------------------------------------------------------
let proxy = null; // { port, stop }
let proxyStarting = null;

async function startProxy() {
  if (proxy || proxyStarting) return;
  proxyStarting = (async () => {
    try {
      pushLog(`starting proxy on port ${config.port} ...`);
      const core = await import("./proxy-core.mjs");
      proxy = await core.startProxy(config, pushLog);
      pushLog(`proxy started OK on http://127.0.0.1:${proxy.port}`);
      broadcastState();
    } catch (error) {
      proxy = null;
      const msg = String(error?.code) === "EADDRINUSE"
        ? `端口 ${config.port} 被占用（可能已有代理在跑），请换一个端口`
        : String(error?.stack || error);
      pushLog(`proxy start FAILED: ${msg}`);
      throw error;
    } finally {
      proxyStarting = null;
    }
  })();
  return proxyStarting;
}

async function stopProxy() {
  if (!proxy) return;
  const p = proxy;
  proxy = null;
  pushLog("stopping proxy ...");
  await p.stop();
  pushLog("proxy stopped");
  broadcastState();
}

async function restartProxy() {
  await stopProxy();
  await startProxy();
}

// ---------------------------------------------------------------------------
// 开机自启动（Windows 登录项；portable exe 直接注册自身路径）
// ---------------------------------------------------------------------------
function applyAutoLaunch(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: process.execPath,
      args: isDev ? [APP_ROOT] : [],
    });
    pushLog(`autoLaunch -> ${enabled ? "on" : "off"} (path=${process.execPath})`);
    return true;
  } catch (error) {
    pushLog(`autoLaunch FAILED: ${String(error?.message || error)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 窗口 / 托盘
// ---------------------------------------------------------------------------
let mainWindow = null;
let tray = null;

function trayIcon() {
  try {
    return nativeImage.createFromPath(path.join(APP_ROOT, "icon.png"));
  } catch {
    return null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 920,
    height: 720,
    title: "WorkBuddy Proxy",
    icon: trayIcon() || undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(APP_ROOT, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(APP_ROOT, "ui", "index.html"));
  mainWindow.on("closed", () => { mainWindow = null; });
}

function createTray() {
  const icon = trayIcon();
  if (!icon || icon.isEmpty()) return;
  tray = new Tray(icon);
  tray.setToolTip("WorkBuddy Proxy");
  const rebuild = () => {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "打开设置", click: () => { if (!mainWindow) createWindow(); else mainWindow.show(); } },
      { label: proxy ? "停止代理" : "启动代理", click: () => { proxy ? stopProxy() : startProxy().catch(() => {}); rebuild(); } },
      { type: "separator" },
      { label: "退出", click: () => { app.exit(0); } },
    ]));
  };
  rebuild();
  tray.on("double-click", () => { if (!mainWindow) createWindow(); else mainWindow.show(); });
}

// 关窗口 = 缩到托盘；托盘退出才真正结束
app.on("window-all-closed", () => { /* 保持托盘运行 */ });
app.on("second-instance", () => { if (!mainWindow) createWindow(); else mainWindow.show(); });

app.whenReady().then(async () => {
  pushLog("app ready");
  applyAutoLaunch(config.autoLaunch);
  createWindow();
  createTray();
  if (config.autoStart) {
    startProxy().catch(() => {});
  }
});

app.on("before-quit", async () => {
  try { if (proxy) await proxy.stop(); } catch {}
});

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function broadcastState() {
  const payload = getStatePayload();
  for (const win of BrowserWindow.getAllWindows()) {
    try { win.webContents.send("state-changed", payload); } catch {}
  }
}

function getStatePayload() {
  let loginActive = false;
  try { loginActive = app.getLoginItemSettings().openAtLogin; } catch {}
  return {
    config,
    running: !!proxy,
    port: proxy?.port ?? null,
    configFile: CONFIG_FILE,
    logFile: LOG_FILE,
    logs: logBuffer,
    autoLaunchActive: loginActive,
  };
}

ipcMain.handle("wb:getState", () => getStatePayload());

ipcMain.handle("wb:saveConfig", async (_e, cfg) => {
  const next = { ...config, ...cfg };
  next.port = Math.max(1, Math.min(65535, Number(next.port) || 8787));
  const needsRestart = proxy && JSON.stringify({ ...next }) !== JSON.stringify(config);
  const autoLaunchChanged = !!next.autoLaunch !== !!config.autoLaunch;
  config = next;
  saveConfig(config);
  if (autoLaunchChanged) applyAutoLaunch(config.autoLaunch);
  if (needsRestart || (proxy && String(proxy.port) !== String(config.port))) {
    await restartProxy();
  }
  broadcastState();
  return getStatePayload();
});

ipcMain.handle("wb:startProxy", async () => {
  try { await startProxy(); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  return { ok: true };
});

ipcMain.handle("wb:stopProxy", async () => {
  await stopProxy();
  return { ok: true };
});

ipcMain.handle("wb:openLogs", async () => {
  shell.openPath(LOG_FILE);
  return true;
});

ipcMain.handle("wb:listModels", async (_e, force) => {
  try {
    const core = await import("./proxy-core.mjs");
    return await core.listModels(config, !!force);
  } catch (e) {
    return [];
  }
});
