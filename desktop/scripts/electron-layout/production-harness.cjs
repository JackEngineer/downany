const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { app, BrowserWindow, ipcMain } = require("electron");

const { runBestEffortCleanup } = require("./cleanup.cjs");
const {
  createFixtureSearchResults,
  createFixtureSnapshot,
} = require("./fixture.cjs");

const HANDLERS = [
  "layout-fixture:request",
  "layout-fixture:getConnectionState",
  "layout-fixture:getLogDir",
  "layout-fixture:getNativeTheme",
  "layout-fixture:noop",
];

function createProductionLayoutHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "downany-layout-"));
  const originalUserData = app.getPath("userData");
  const snapshot = createFixtureSnapshot(tempDir);
  const searchResults = createFixtureSearchResults();
  let handlersInstalled = false;
  let win = null;
  const requests = [];
  const rendererErrors = [];

  app.setPath("userData", path.join(tempDir, "user-data"));

  function installHandlers() {
    if (handlersInstalled) return;
    handlersInstalled = true;
    ipcMain.handle("layout-fixture:request", (_event, method, payload = {}) => {
      requests.push({ method, payload });
      if (method === "app.getSnapshot") return snapshot;
      if (method === "history.list") return { items: [], total: 0 };
      if (method === "settings.get") return snapshot.settings;
      if (method === "app.runMigration") return { status: "skipped" };
      if (method === "download.parseUrls") {
        const parseId = "layout-parse";
        setTimeout(() => {
          if (!win || win.isDestroyed()) return;
          (payload.urls || []).forEach((url, index) => win.webContents.send("layout-fixture:event", {
            event: "download.parseResult",
            payload: { parseId, index, url, ok: true, info: { title: "Layout video", platform: "web", formats: [], thumbnail_url: "" } },
          }));
        }, 30);
        return { parseId };
      }
      if (method === "search.query") {
        const searchId = String(payload.searchId || "");
        win?.webContents.send("layout-fixture:event", {
          event: "search.result",
          payload: {
            searchId,
            ok: true,
            query: String(payload.query || ""),
            platform: String(payload.platform || "youtube"),
            items: searchResults,
          },
        });
        return { searchId };
      }
      return {};
    });
    ipcMain.handle("layout-fixture:getConnectionState", () => "connected");
    ipcMain.handle("layout-fixture:getLogDir", () => path.join(tempDir, "logs"));
    ipcMain.handle("layout-fixture:getNativeTheme", () => "dark");
    ipcMain.handle("layout-fixture:noop", () => undefined);
  }

  async function open(width, height) {
    installHandlers();
    win = new BrowserWindow({
      width,
      height,
      useContentSize: true,
      show: false,
      backgroundColor: "#0b0d10",
      ...(process.platform === "darwin"
        ? {
            titleBarStyle: "hiddenInset",
            trafficLightPosition: { x: 14, y: 14 },
            transparent: true,
          }
        : {}),
      webPreferences: {
        preload: path.join(__dirname, "production-preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: `layout-${path.basename(tempDir)}`,
      },
    });
    win.webContents.session.webRequest.onBeforeRequest(
      { urls: ["http://*/*", "https://*/*"] },
      (_details, done) => done({ cancel: true }),
    );
    win.webContents.on("console-message", (_event, level, message) => {
      if (level >= 3) rendererErrors.push(message);
    });
    await win.loadFile(path.join(__dirname, "..", "..", "dist", "index.html"));
    await win.webContents.insertCSS(".ui-button, .wb-video-result * { transition: none !important; } .wb-video-result { animation: none !important; }");
    return win;
  }

  async function resize(width, height) {
    if (!win || win.isDestroyed()) throw new Error("Production fixture window is closed");
    win.setContentSize(width, height);
    await win.webContents.executeJavaScript(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      true,
    );
  }

  async function capture(name) {
    const root = process.env.DOWNANY_LAYOUT_SCREENSHOT_DIR;
    if (!root || !win || win.isDestroyed()) return "";
    fs.mkdirSync(root, { recursive: true });
    const target = path.join(root, `${name}-fixture.png`);
    fs.writeFileSync(target, (await win.capturePage()).toPNG());
    return target;
  }

  async function dispose() {
    const windowToDispose = win;
    const shouldRemoveHandlers = handlersInstalled;
    win = null;
    handlersInstalled = false;

    await runBestEffortCleanup([
      {
        label: "分离生产窗口调试器",
        run: () => {
          if (windowToDispose?.webContents.debugger.isAttached()) {
            windowToDispose.webContents.debugger.detach();
          }
        },
      },
      {
        label: "销毁生产窗口",
        run: () => {
          if (windowToDispose && !windowToDispose.isDestroyed()) {
            windowToDispose.destroy();
          }
        },
      },
      ...HANDLERS.map((channel) => ({
        label: `移除 IPC handler ${channel}`,
        run: () => {
          if (shouldRemoveHandlers) ipcMain.removeHandler(channel);
        },
      })),
      {
        label: "恢复 Electron userData 路径",
        run: () => app.setPath("userData", originalUserData),
      },
      // Chromium can retain cache handles until app exit on Windows. Keep this
      // freshly owned directory as evidence instead of racing recursive deletion.
    ]);
  }

  return { open, resize, dispose, capture, tempDir, requests, rendererErrors };
}

module.exports = { createProductionLayoutHarness };
