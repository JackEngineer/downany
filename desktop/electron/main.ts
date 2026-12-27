import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  Notification,
  nativeTheme,
  net,
  protocol,
  safeStorage,
  session,
  shell,
} from "electron";
import { AgentChatService, type AgentChatConfigInput } from "./agentChat";
import { assistantMessageFromItems } from "./assistantInbound";
import { MediaWorkbench } from "./mediaWorkbench";
import type { ExportRequest } from "./mediaTypes";
import { writeStderr } from "./stdio";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import type * as http from "node:http";

import {
  BRIDGE_HOST,
  BRIDGE_PORT,
  startBridgeServer,
  type BridgeEnqueueItem,
  type BridgeEnqueueResult,
  type BridgeTaskStatus,
} from "./bridgeServer";
import { ClipboardWatcher, extractUrlsFromText } from "./clipboardWatcher";
import {
  MAIN_WINDOW_GEOMETRY,
  syncWindowBackgrounds,
  windowChromeOptions,
  type WindowThemeSource,
} from "./windowChrome";
import {
  extractAddsFromArgv,
  isOpenDeepLink,
  parseDeepLinkAdd,
  type DeepLinkAddPayload,
} from "./deepLink";
import {
  decideBridgeEnqueue,
  isSidecarAcceptingEnqueue,
} from "./enqueueGate";
import { buildAppMenu } from "./menu";
import { ConnectionState } from "./protocol";
import { runtimeInfo } from "./runtimeInfo";
import { registerProtocolClient } from "./protocolClient";
import { SidecarProcess, resolveRepoRoot } from "./sidecar";
import { agentSkillPath, resolveMediaBinDir, resourcesRoot } from "./paths";
import { openSettingsWindow } from "./settingsWindow";
import { TaskTracker } from "./taskTracker";
import { TaskProgressRelay } from "./taskProgressRelay";
import { TrayController } from "./tray";
import { parseWeblocUrl } from "./webloc";
import { resolveOpenablePath } from "./resolveOpenablePath";
import { patchThumbnailRequestHeaders } from "./thumbnailReferrer";
import {
  loadWindowState,
  sanitizeBounds,
  saveWindowState,
} from "./windowState";
import { checkForAppUpdates } from "./appUpdater";
import { resolveDownanyDataDir, resolveDownanyLogDir } from "./appDataDir";
import { initializePrimaryInstance } from "./singleInstance";
import {
  getExtractWindow,
  getExtractSession,
  openExtractWindow,
  getPlayedDouyinVideo,
  getExtractRecoveryTaskId,
  enqueueExtractMedia,
  locateExtractMedia,
} from "./extractWindow";
import { createEmbeddedDouyinRetry } from "./embeddedDouyinRetry";
import { TelegramController } from "./telegram/controller";
import { registerTelegramIpc } from "./telegram/ipc";
import { createOptionalTelegramSupervisor } from "./telegram/runtimeFactory";
import { TelegramVideoSegmenter } from "./telegram/videoSegmenter";
import { EngineUpdater, recoverEngineActivation } from "./engineUpdater";
import { createQuitHandler } from "./quitSequence";

/** 本地抽帧封面：sidecar 写入 Downany 数据目录 thumbnails/{taskId}.jpg */
const LOCAL_THUMB_SCHEME = "downany-thumb";

let mediaWorkbench: MediaWorkbench | undefined;
let agentChat: AgentChatService | undefined;
const sidecarEventListeners = new Set<(event: { event: string; payload: Record<string, unknown> }) => void>();

protocol.registerSchemesAsPrivileged([
  { scheme: "downany-media", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
  {
    scheme: LOCAL_THUMB_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

function downanyDataDir(): string {
  return resolveDownanyDataDir(process.env, process.platform, app.getPath("home"));
}

function installLocalThumbnailProtocol(): void {
  protocol.handle(LOCAL_THUMB_SCHEME, (request) => {
    try {
      const parsed = new URL(request.url);
      const taskId = decodeURIComponent(
        (parsed.hostname || parsed.pathname.replace(/^\/+/, "") || "").trim(),
      );
      if (!taskId || taskId.includes("..") || taskId.includes("/") || taskId.includes("\\")) {
        return new Response("bad request", { status: 400 });
      }
      const filePath = path.join(
        downanyDataDir(),
        "thumbnails",
        `${taskId}.jpg`,
      );
      if (!fs.existsSync(filePath)) {
        return new Response("not found", { status: 404 });
      }
      return net.fetch(pathToFileURL(filePath).href);
    } catch {
      return new Response("error", { status: 500 });
    }
  });
}

function installThumbnailReferrerFix(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: [
        "*://*.phncdn.com/*",
        "*://phncdn.com/*",
        "*://*.xhscdn.com/*",
        "*://xhscdn.com/*",
      ],
    },
    (details, callback) => {
      callback({
        requestHeaders: patchThumbnailRequestHeaders(
          details.url,
          details.requestHeaders as Record<string, string>,
        ),
      });
    },
  );
}

let mainWindow: BrowserWindow | null = null;
let sidecar: SidecarProcess | null = null;
let telegramController: TelegramController | null = null;
let saveStateTimer: NodeJS.Timeout | null = null;
let sidecarReady = false;
let sidecarStartup: Promise<void> | null = null;
let engineUpdater: EngineUpdater | null = null;
let engineActivating = false;
let bridgeServer: http.Server | null = null;
let menuBarMode = false;
let isQuitting = false;
const pendingEnqueueItems: BridgeEnqueueItem[] = [];

const taskTracker = new TaskTracker();
const taskProgressRelay = new TaskProgressRelay(
  (updates) => {
    taskTracker.applyProgressBatch(updates);
    broadcastAll("sidecar:event", { event: "task.progressBatch", payload: { updates } });
    updateDockUi(false);
  },
  (callback, delayMs) => setTimeout(callback, delayMs),
  (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
);
const clipboardWatcher = new ClipboardWatcher((urls) => {
  enqueueFromExternal(urls.map((url) => ({ url })));
});

const tray = new TrayController({
  onShowWindow: () => {
    if (!mainWindow) {
      createWindow();
    }
    focusMainWindow();
  },
  onAddFromClipboard: () => {
    const urls = extractUrlsFromText(clipboard.readText());
    if (urls.length > 0) enqueueFromExternal(urls.map((url) => ({ url })));
  },
  onPauseAll: () => { if (!engineActivating) void sidecar?.request("download.pauseAll", {}); },
  onResumeAll: () => { if (!engineActivating) void sidecar?.request("download.resumeAll", {}); },
  onFocusTask: (taskId) => {
    if (!mainWindow) {
      createWindow();
    }
    focusMainWindow();
    mainWindow?.webContents.send("app:highlightTask", taskId);
  },
  onQuit: () => app.quit(),
});

function focusMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function dedupeItems(items: BridgeEnqueueItem[]): BridgeEnqueueItem[] {
  const unique: BridgeEnqueueItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const url = (item.url || "").trim();
    const key = JSON.stringify([url,item.route,item.quality || "best",item.audio_only === true]);
    if (!url || seen.has(key)) continue;
    seen.add(key);
    unique.push({
      url,
      ...(item.route ? { route: item.route } : {}),
      ...(item.title ? { title: item.title } : {}),
      ...(item.media_title_verified === true ? { media_title_verified: true } : {}),
      ...(item.headers ? { headers: item.headers } : {}),
      ...(item.quality ? { quality: item.quality } : {}),
      ...(item.audio_only !== undefined ? { audio_only: item.audio_only } : {}),
      ...(item.download_subtitles ? { download_subtitles: item.download_subtitles } : {}),
      ...(item.pageUrl ? { pageUrl: item.pageUrl } : {}),
      ...(item.thumbnail_url ? { thumbnail_url: item.thumbnail_url } : {}),
    });
  }
  return unique;
}

function urlsFromItems(items: BridgeEnqueueItem[]): string[] {
  return items.map((item) => item.url);
}

function queuePendingItems(items: BridgeEnqueueItem[]): void {
  for (const item of items) {
    if (!pendingEnqueueItems.some((p) => p.url === item.url)) {
      pendingEnqueueItems.push(item);
    }
  }
}

function markSidecarReady(ready: boolean): void {
  sidecarReady = ready && !engineActivating && !isQuitting;
  if (sidecarReady) {
    void flushPendingEnqueue();
  }
}

function payloadToItem(payload: DeepLinkAddPayload): BridgeEnqueueItem {
  return {
    url: payload.url,
    ...(payload.quality ? { quality: payload.quality } : {}),
    ...(payload.audioOnly ? { audio_only: true } : {}),
    ...(payload.downloadSubtitles ? { download_subtitles: true } : {}),
  };
}

const pendingAssistantMessages: string[] = [];
let assistantReady = false;

function deliverAssistantMessage(text: string): void {
  if (!text) return;
  if (!mainWindow) {
    if (app.isReady()) createWindow();
  } else {
    focusMainWindow();
  }
  if (!assistantReady || !mainWindow) {
    pendingAssistantMessages.push(text);
    return;
  }
  mainWindow.webContents.send("app:agentInbound", text);
}

function enqueueFromExternal(items: BridgeEnqueueItem[]): void {
  const unique = dedupeItems(items);
  if (unique.length === 0) return;

  if (!sidecarReady || !sidecar) {
    queuePendingItems(unique);
    return;
  }

  deliverAssistantMessage(assistantMessageFromItems(unique));
}

function extractTaskIds(result: unknown): string[] {
  if (!result || typeof result !== "object") return [];
  const raw = (result as { taskIds?: unknown; task_ids?: unknown }).taskIds
    ?? (result as { task_ids?: unknown }).task_ids;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    .map((id) => id.trim());
}

function trackedToBridgeStatus(t: {
  id: string;
  title: string;
  status: string;
  progress: number;
  errorMessage: string;
  errorCode?: string;
  filePath?: string;
}): BridgeTaskStatus {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    progress: t.progress,
    error: t.status === "failed" ? "下载未完成，请在百纳查看详情" : "",
    errorCode: t.errorCode,
    hasFile: t.status === "completed" && Boolean(t.filePath) && fs.existsSync(t.filePath!),
    fileName: t.status === "completed" && t.filePath ? path.basename(t.filePath) : undefined,
  };
}

async function flushEnqueueItems(
  items: BridgeEnqueueItem[],
  redactErrors = false,
): Promise<BridgeEnqueueResult> {
  if (!sidecar || engineActivating || isQuitting || items.length === 0) {
    return { ok: false, error: "下载服务未就绪" };
  }
  focusMainWindow();
  const urls = urlsFromItems(items);
  try {
    const created = await sidecar.request("download.createTasks", {
      urls,
      expand_playlists: false,
      items: items.map((item) => ({
        url: item.url,
        title: item.title || undefined,
        media_title_verified: item.media_title_verified === true,
        browser_extension: true,
        direct_media: item.route === "media",
        headers: item.headers || undefined,
        quality: item.quality || undefined,
        audio_only: item.audio_only,
        download_subtitles: item.download_subtitles || undefined,
        pageUrl: item.pageUrl || undefined,
        thumbnail_url: item.thumbnail_url || undefined,
      })),
    });
    const taskIds = extractTaskIds(created);
    mainWindow?.webContents.send("app:navigate", "queue");
    mainWindow?.webContents.send("app:externalEnqueue", {
      count: items.length,
      urls,
      taskIds,
    });
    await refreshDockFromSnapshot();
    // 快照尚未含新任务时，先种子化 pending，避免扩展立刻 /tasks 得到 unknown
    for (let i = 0; i < taskIds.length; i++) {
      const id = taskIds[i];
      if (taskTracker.getByIds([id])[0]?.status === "unknown") {
        taskTracker.applyEvent({
          event: "task.updated",
          payload: {
            task: {
              id,
              title: items[i]?.title || items[0]?.title || "",
              status: "pending",
              progress: 0,
            },
          },
        });
      }
    }
    return { ok: true, count: items.length, taskIds };
  } catch (err) {
    const message = redactErrors ? "加入下载失败，请重试" : String(err);
    writeStderr(`外部入队失败: ${message}\n`);
    mainWindow?.webContents.send("app:externalEnqueue", {
      count: 0,
      urls,
      error: message,
    });
    return { ok: false, error: message, count: 0 };
  }
}

async function enqueueFromBridge(
  items: BridgeEnqueueItem[],
): Promise<BridgeEnqueueResult> {
  const unique = dedupeItems(items);
  if (unique.length === 0) {
    return { ok: false, error: "没有有效的 URL" };
  }
  const connected =
    Boolean(sidecar) &&
    isSidecarAcceptingEnqueue(sidecar!.getConnectionState());
  const decision = decideBridgeEnqueue(sidecarReady && connected);
  if (decision.kind === "defer") {
    // 不暂存：扩展会等桥就绪后自行重试，避免与 pending flush 重复入队
    focusMainWindow();
    return { ok: false, error: decision.error, count: 0 };
  }
  return flushEnqueueItems(unique);
}

async function flushPendingEnqueue(): Promise<void> {
  if (pendingEnqueueItems.length === 0) return;
  if (!sidecarReady || !sidecar) return;
  const items = pendingEnqueueItems.splice(0, pendingEnqueueItems.length);
  deliverAssistantMessage(assistantMessageFromItems(items));
}

function currentRuntimeInfo() {
  const state = engineActivating ? "reconnecting" : engineUpdater?.recoveryRequired ? "failed" : sidecar?.getConnectionState() ?? "disconnected";
  return runtimeInfo(app.getVersion(), sidecar?.getRunningVersion(), state, bridgeServer?.listening ? "listening" : "unavailable");
}

function startBridge(): void {
  if (bridgeServer) return;
  try {
    const server = startBridgeServer({
      enqueue: enqueueFromBridge,
      getStatus: () => ({
        ...currentRuntimeInfo(),
        sidecarReady:
          sidecarReady &&
          Boolean(sidecar) &&
          isSidecarAcceptingEnqueue(sidecar!.getConnectionState()),
      }),
      getTasks: (ids) => taskTracker.getByIds(ids).map(trackedToBridgeStatus),
      retryTask: async (id) => {
        const task = taskTracker.getByIds([id])[0];
        if (!task || !["failed", "cancelled"].includes(task.status)) return { ok: false, error: "任务不存在或当前不能重试" };
        if (!sidecar || !sidecarReady || engineActivating || isQuitting) return { ok: false, error: "下载服务未就绪" };
        try {
          await sidecar.request("download.retry", { taskId: id, browser_extension: true });
          await refreshDockFromSnapshot();
          return { ok: true, taskIds: [id] };
        } catch { return { ok: false, error: "原任务重试失败，请在百纳查看具体原因" }; }
      },
      revealTask: async (id) => {
        const task = taskTracker.getByIds([id])[0];
        if (!task || task.status !== "completed" || !task.filePath || !fs.existsSync(task.filePath)) {
          return { ok: false, error: "成品文件已移动或未完成，请在百纳查看任务" };
        }
        shell.showItemInFolder(resolveOpenablePath(task.filePath));
        return { ok: true, taskIds: [id] };
      },
      focusTask: async (id) => {
        const task = taskTracker.getByIds([id])[0];
        if (!task || task.status === "unknown") return { ok: false, error: "任务已移除或暂未恢复" };
        focusMainWindow();
        mainWindow?.webContents.send("app:navigate", "queue");
        mainWindow?.webContents.send("app:highlightTask", id);
        return { ok: true, taskIds: [id] };
      },
    });
    bridgeServer = server;
    server.once("listening", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : BRIDGE_PORT;
      writeStderr(
        `扩展桥已监听 http://${BRIDGE_HOST}:${port}/enqueue\n`,
      );
    });
    server.once("error", (err) => {
      if (bridgeServer === server) bridgeServer = null;
      writeStderr(`扩展桥启动失败: ${String(err)}\n`);
    });
  } catch (err) {
    writeStderr(`扩展桥启动失败: ${String(err)}\n`);
  }
}

function stopBridge(): void {
  if (!bridgeServer) return;
  bridgeServer.close();
  bridgeServer = null;
}

function handleDeepLinkRaw(raw: string): void {
  if (isOpenDeepLink(raw)) {
    if (mainWindow) {
      focusMainWindow();
    } else if (app.isReady()) {
      createWindow();
      focusMainWindow();
    }
    // ready 之前由 open-url 触发：whenReady 里 createWindow 即可
    return;
  }
  const payload = parseDeepLinkAdd(raw);
  if (payload) enqueueFromExternal([payloadToItem(payload)]);
}

function handleArgv(argv: readonly string[]): void {
  for (const arg of argv) {
    if (isOpenDeepLink(arg)) {
      if (mainWindow) focusMainWindow();
      break;
    }
  }
  const adds = extractAddsFromArgv(argv);
  if (adds.length > 0) enqueueFromExternal(adds.map(payloadToItem));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    focusMainWindow();
    handleArgv(commandLine);
  });
}

// macOS：协议打开（可早于 ready）
app.on("open-url", (event, url) => {
  event.preventDefault();
  handleDeepLinkRaw(url);
});

// macOS：拖到 Dock 图标的 .webloc / URL 文件
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  try {
    if (filePath.toLowerCase().endsWith(".webloc")) {
      const content = fs.readFileSync(filePath, "utf-8");
      const url = parseWeblocUrl(content);
      if (url) {
        focusMainWindow();
        enqueueFromExternal([{ url }]);
      }
    } else {
      writeStderr(`open-file 收到未支持的文件: ${filePath}\n`);
    }
  } catch (err) {
    writeStderr(`open-file 处理失败: ${String(err)}\n`);
  }
});

registerProtocolClient(app, {
  env: process.env, defaultApp: process.defaultApp,
  execPath: process.execPath, argv: process.argv,
});
// 冷启动：部分平台把协议 URL 放在 argv
handleArgv(process.argv);

function scheduleSaveWindowState(): void {
  if (!mainWindow) return;
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    if (mainWindow) saveWindowState(mainWindow);
  }, 400);
}

function createWindow(): void {
  const raw = loadWindowState();
  const state = sanitizeBounds(raw);

  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: MAIN_WINDOW_GEOMETRY.minWidth,
    minHeight: MAIN_WINDOW_GEOMETRY.minHeight,
    title: "Downany · 百纳",
    show: false,
    ...windowChromeOptions(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (state.isMaximized) {
    mainWindow.maximize();
  }

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  mainWindow.on("resize", scheduleSaveWindowState);
  mainWindow.on("move", scheduleSaveWindowState);
  mainWindow.on("close", (event) => {
    // 菜单栏模式：关闭主窗口只隐藏，应用继续驻留
    if (menuBarMode && !isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
      return;
    }
    if (mainWindow) saveWindowState(mainWindow);
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function broadcastState(state: ConnectionState): void {
  broadcastAll("sidecar:state", state);
}

function broadcastAll(channel: string, ...args: unknown[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, ...args);
  }
}

function showSettingsWindow(
  focus?: "cookies" | "network" | "downloadTool" | "download",
): void {
  openSettingsWindow(path.join(__dirname, "preload.js"), focus);
}

function isWindowFocused(): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
}

function notifyTaskResult(kind: "completed" | "failed", title: string, taskId: string): void {
  if (isWindowFocused()) return;
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: kind === "completed" ? "下载完成" : "下载失败",
    body: title || "任务已更新",
    ...(kind === "failed" ? { actions: [{ type: "button" as const, text: "重试" }] } : {}),
  });
  n.on("click", () => {
    focusMainWindow();
    mainWindow?.webContents.send("app:highlightTask", taskId);
  });
  if (kind === "failed") {
    n.on("action", () => {
      if (!engineActivating) void sidecar?.request("download.retry", { taskId });
      focusMainWindow();
      mainWindow?.webContents.send("app:highlightTask", taskId);
    });
  }
  n.show();
}

let dockProgressEnabled = true;

/** 由 TaskTracker 驱动 Dock 角标 + 进度条 + 托盘菜单（进度事件频繁时跳过菜单重建）。 */
function updateDockUi(rebuildMenu = true): void {
  const active = taskTracker.activeCount();
  if (process.platform === "darwin" && app.dock) {
    app.dock.setBadge(active > 0 ? String(active) : "");
  }
  mainWindow?.setProgressBar(
    dockProgressEnabled ? taskTracker.aggregateProgress() : -1,
  );
  if (rebuildMenu && tray.enabled) {
    tray.update(active, taskTracker.recent());
  }
}

function syncMenuBarMode(enabled: boolean): void {
  menuBarMode = enabled;
  if (process.platform === "darwin") {
    if (enabled) {
      tray.enable();
      tray.update(taskTracker.activeCount(), taskTracker.recent());
      app.dock.hide();
    } else {
      tray.disable();
      app.dock.show();
    }
    return;
  }
  if (process.platform === "win32" || process.platform === "linux") {
    if (enabled) {
      tray.enable();
      tray.update(taskTracker.activeCount(), taskTracker.recent());
    } else {
      tray.disable();
    }
  }
}

async function refreshDockFromSnapshot(): Promise<void> {
  if (!sidecar) return;
  try {
    const snap = (await sidecar.request("app.getSnapshot", {})) as {
      tasks?: Array<{ id?: string; title?: string; status?: string; progress?: number }>;
    };
    taskProgressRelay.clear();
    taskTracker.hydrate(snap.tasks || []);
    updateDockUi();
  } catch {
    // ignore
  }
}

function installMenu(): void {
  const menu = buildAppMenu(() => mainWindow, showSettingsWindow);
  Menu.setApplicationMenu(menu);
}

function syncClipboardWatcher(enabled: boolean): void {
  if (enabled) {
    clipboardWatcher.start();
  } else {
    clipboardWatcher.stop();
  }
}

async function startSidecar(): Promise<void> {
  recoverEngineActivation(downanyDataDir());
  const repoRoot = resolveRepoRoot(__dirname);
  sidecar = new SidecarProcess({ repoRoot, appVersion: app.getVersion() });
  engineUpdater = new EngineUpdater({
    dataDir: downanyDataDir(),
    request: async (method, payload) => {
      if (!sidecar) throw new Error("下载服务未启动");
      return sidecar.request(method, payload);
    },
    restart: async () => {
      if (!sidecar) throw new Error("下载服务未启动");
      await sidecar.restart();
    },
    freezeOtherWork: async () => telegramController ? telegramController.tryFreezeForEngine() : true,
    resumeOtherWork: async () => { telegramController?.resumeAfterEngine(); },
    setActivating: (value) => {
      engineActivating = value;
      if (value) {
        sidecarReady = false;
        broadcastState("reconnecting");
      } else if (!isQuitting) {
        const state = sidecar?.getConnectionState() ?? "disconnected";
        broadcastState(state);
        markSidecarReady(state === "connected");
        void refreshDockFromSnapshot();
      }
    },
  });
  sidecar.on("state", (state: ConnectionState) => {
    if (engineActivating) {
      broadcastState(engineUpdater?.recoveryRequired || state === "failed" ? "failed" : "reconnecting");
      return;
    }
    broadcastState(state);
    // 与真实连接态同步：重连成功后自动冲刷 pending；失联后拒收假成功
    if (isSidecarAcceptingEnqueue(state)) {
      markSidecarReady(true);
    } else if (!isQuitting) {
      sidecarReady = false;
      taskProgressRelay.clear();
    }
  });
  sidecar.on("event", (event: { event: string; payload: Record<string, unknown> }) => {
    for (const listener of [...sidecarEventListeners]) {
      try { listener(event); } catch { /* 助手订阅失败不影响任务进度转发 */ }
    }
    const name = event.event;
    if (name === "task.progress") {
      taskProgressRelay.enqueue(event);
      return;
    }
    const task = event.payload.task as { id?: string; status?: string } | undefined;
    if (name === "task.completed" || name === "task.failed" || name === "task.removed"
      || (name === "task.updated" && task?.status !== "downloading")) {
      taskProgressRelay.drop(String(event.payload.taskId || event.payload.task_id || task?.id || ""));
    }
    broadcastAll("sidecar:event", event);
    if (name === "settings.changed") {
      const settings = event.payload.settings as
        | { clipboard_monitor?: boolean; menu_bar_mode?: boolean; dock_progress?: boolean }
        | undefined;
      syncClipboardWatcher(Boolean(settings?.clipboard_monitor));
      syncMenuBarMode(Boolean(settings?.menu_bar_mode));
      dockProgressEnabled = settings?.dock_progress !== false;
      updateDockUi(false);
    }
    if (
      name === "task.added" ||
      name === "task.updated" ||
      name === "task.completed" ||
      name === "task.failed" ||
      name === "task.removed"
    ) {
      taskTracker.applyEvent(event);
      updateDockUi();
    }
    if (name === "task.completed" || name === "task.failed") {
      const task = event.payload.task as { title?: string } | undefined;
      const title = task?.title || String(event.payload.taskId || "");
      notifyTaskResult(
        name === "task.completed" ? "completed" : "failed",
        title,
        String(event.payload.taskId || ""),
      );
    }
  });
  sidecar.on("log", (chunk: string) => {
    writeStderr(chunk);
  });
  sidecar.on("reconnected", () => {
    if (engineActivating) return;
    markSidecarReady(true);
    void sidecar?.request("app.getSnapshot", {}).then((snap) => {
      broadcastAll("sidecar:event", {
        event: "sidecar.health",
        payload: { snapshot: snap },
      });
      void refreshDockFromSnapshot();
    });
  });
  // 启动控制器前先固定这一次 Sidecar 启动 promise。Renderer 可能在窗口
  // 首次加载时立刻调用 Telegram IPC；这些请求必须等握手完成后再写入
  // stdout，否则会把“服务尚未连接”暴露成一次性的初始化失败。
  const sidecarStart = sidecar.start();
  let resolveTelegramSupervisorReady: () => void = () => undefined;
  const telegramSupervisorReady = new Promise<void>((resolve) => {
    resolveTelegramSupervisorReady = resolve;
  });
  const supervisorSetup = sidecarStart.then(async () => {
    let telegramSupervisor;
    try {
      telegramSupervisor = await createOptionalTelegramSupervisor({
      fromDir: __dirname,
      isPackaged: app.isPackaged,
      platform: process.platform,
      resourcesPath: resourcesRoot(__dirname),
      dataDir: downanyDataDir(),
      env: process.env,
      log: (level, message) => writeStderr(`[Telegram ${level}] ${message}\n`),
    });
  } catch (error) {
    writeStderr(`Telegram 本地服务资源校验失败: ${String(error)}\n`);
  }
    telegramController?.attachSupervisor(telegramSupervisor ?? undefined);
  }).catch(() => undefined).finally(() => resolveTelegramSupervisorReady());
  telegramController = new TelegramController(
    async (method, payload) => {
      await sidecarStart;
      const current = sidecar;
      if (!current) throw new Error("Sidecar 未连接");
      return current.request(method, payload);
    },
    downanyDataDir(),
    (error) => writeStderr(`Telegram: ${error.message}\n`),
    undefined,
    telegramSupervisorReady,
    undefined,
    app.isPackaged ? undefined : (process.env.DOWNANY_TELEGRAM_LOCAL_API_BASE || process.env.DOWNANY_TELEGRAM_API_BASE),
    new TelegramVideoSegmenter({
      dataDir: downanyDataDir(),
      ffmpegPath: path.join(
        resourcesRoot(__dirname),
        "bin",
        process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
      ),
    }),
  );
  await sidecarStart;
  await supervisorSetup;
  try {
    await telegramController.start();
  } catch (error) {
    writeStderr(`Telegram 恢复失败: ${String(error)}\n`);
  }
  void refreshDockFromSnapshot();

  try {
    const snap = (await sidecar.request("app.getSnapshot", {})) as {
      settings?: { clipboard_monitor?: boolean; menu_bar_mode?: boolean; dock_progress?: boolean };
      tasks?: Array<{ id?: string; title?: string; status?: string; progress?: number }>;
    };
    taskTracker.hydrate(snap.tasks || []);
    dockProgressEnabled = snap.settings?.dock_progress !== false;
    updateDockUi();
    syncClipboardWatcher(Boolean(snap.settings?.clipboard_monitor));
    syncMenuBarMode(Boolean(snap.settings?.menu_bar_mode));
  } catch {
    // ignore
  }

  // 显式再拉一次迁移状态，供设置窗口展示（服务端启动时已跑过，通常为 skipped）
  try {
    const migration = await sidecar.request("app.runMigration", {});
    broadcastAll("app:migration", migration);
  } catch (err) {
    writeStderr(`迁移查询失败: ${String(err)}\n`);
  }
}

function registerIpc(): void {
  const retryEmbeddedDouyin = createEmbeddedDouyinRetry({
    readTask: async (id) => {
      if (sidecarStartup) await sidecarStartup;
      if (!sidecar || engineActivating) return undefined;
      const snapshot = await sidecar.request("app.getSnapshot", {}) as { tasks: { id: string; url: string; status: string }[] };
      return snapshot.tasks.find((task) => task.id === id);
    },
    nativeFetch: (input, init) => getExtractSession().fetch(input, init),
    capturedVideo: getPlayedDouyinVideo,
    openPlayback: (url, id) => { openExtractWindow(url, id); },
    apply: async (taskId, video) => {
      if (!sidecar || engineActivating) throw new Error("unavailable");
      await sidecar.request("download.retryEmbeddedDouyin", { taskId, ...video });
    },
  });
  ipcMain.handle("extract:retryOriginal", async (event) => {
    const id = getExtractRecoveryTaskId();
    if (event.sender !== getExtractWindow()?.webContents || !id) return { ok: false, code: "invalid" };
    return retryEmbeddedDouyin(id);
  });
  ipcMain.handle("app:retryEmbeddedDouyin", async (event, id: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || typeof id !== "string") return { ok: false, code: "invalid" };
    return retryEmbeddedDouyin(id);
  });
  registerTelegramIpc(() => {
    if (engineActivating) throw new Error("下载工具正在启用，请稍后重试");
    return telegramController;
  });
  mediaWorkbench = new MediaWorkbench({
    dataDir: resolveDownanyDataDir(process.env, process.platform, app.getPath("home")), binDir: resolveMediaBinDir(__dirname),
    lookup: async (id) => {
      if (sidecarStartup) await sidecarStartup;
      const result = await sidecar?.request("app.getSnapshot", {}) as { tasks?: { id: string; status: string; file_path: string }[] } | undefined;
      return result?.tasks?.find(task => task.id === id);
    },
    changed: job => broadcastAll("sidecar:event", { event: "media.export", payload: { job } }),
  });
  protocol.handle("downany-media", request => mediaWorkbench!.respond(request));
  ipcMain.handle("media:inspect", async (_event, id: unknown) => {
    try { return await mediaWorkbench!.inspect(id); } catch { return { taskId: typeof id === "string" ? id : "", files: [], duration: 0, width: 0, height: 0, video: "", audio: "", error: "not_ready" }; }
  });
  ipcMain.handle("media:jobs", () => mediaWorkbench!.listJobs());
  ipcMain.handle("media:export", async (_event, input: ExportRequest) => {
    if (isQuitting || engineActivating) throw Error("应用忙碌，请稍后重试");
    try { return await mediaWorkbench!.start(input); } catch { throw Error("无法导出，请检查文件与时间范围，或等待当前导出结束"); }
  });
  ipcMain.handle("media:cancel", (_event, id: unknown) => mediaWorkbench!.cancel(id));
  ipcMain.handle("media:open", async (_event, taskId: unknown, fileId: unknown, reveal: unknown) => {
    try { const filePath = await mediaWorkbench!.filePath(taskId, fileId); if (reveal === true) shell.showItemInFolder(filePath); else { const error = await shell.openPath(filePath); if (error) throw Error("open_failed"); } } catch { throw Error("文件不存在或无法打开"); }
  });
  agentChat = new AgentChatService({
    dataDir: downanyDataDir(),
    codec: safeStorage,
    sidecarRequest: async (method, payload) => {
      if (sidecarStartup) await sidecarStartup;
      if (!sidecar || engineActivating || isQuitting) throw new Error("下载服务未就绪，请稍后重试");
      return sidecar.request(method, payload);
    },
    onSidecarEvent: (handler) => {
      sidecarEventListeners.add(handler);
      return () => { sidecarEventListeners.delete(handler); };
    },
    openPath: async (target, reveal) => {
      if (reveal) {
        shell.showItemInFolder(target);
        return;
      }
      const err = await shell.openPath(target);
      if (err) throw new Error(err);
    },
    skillText: (() => {
      try { return fs.readFileSync(agentSkillPath(__dirname), "utf8"); } catch { return ""; }
    })(),
    log: (message) => writeStderr(`${message}\n`),
  });
  ipcMain.handle("chat:getEndpoint", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("仅主窗口可使用助手");
    return agentChat!.getEndpoint();
  });
  ipcMain.handle("chat:getConfig", () => agentChat!.getConfig());
  ipcMain.handle("chat:saveConfig", (_event, input: AgentChatConfigInput) => agentChat!.saveConfig(input));
  ipcMain.handle("chat:takeInbound", () => {
    assistantReady = true;
    return pendingAssistantMessages.splice(0, pendingAssistantMessages.length);
  });
  ipcMain.handle("sidecar:request", async (_evt, method: string, payload: unknown) => {
    if (sidecarStartup) {
      await sidecarStartup;
    }
    if (!sidecar) {
      throw new Error("Sidecar 未启动");
    }
    // 启用控制方法只允许 Main 调用，Renderer 不能绕过事务与其他业务门禁。
    if (method === "updater.freezeEngine" || method === "updater.unfreezeEngine" || method === "download.retryEmbeddedDouyin") {
      throw new Error("不支持的下载工具操作");
    }
    if (method === "updater.checkYtDlp") return engineUpdater!.check();
    if (method === "updater.getEngineState") return engineUpdater!.getState();
    if (method === "updater.updateYtDlp") {
      if (payload && Object.keys(payload as object).length) throw new Error("下载工具更新不接受自定义来源");
      const result = await engineUpdater!.update();
      if (engineUpdater!.recoveryRequired) broadcastState("failed");
      return result;
    }
    if (engineActivating && !["app.ping", "app.getSnapshot", "settings.get", "updater.checkHealth", "updater.getEngineState"].includes(method)) {
      throw new Error("下载工具正在启用，请稍后重试");
    }
    return sidecar.request(method, (payload as Record<string, unknown>) || {});
  });

  ipcMain.handle("app:getRuntimeInfo", () => currentRuntimeInfo());
  ipcMain.handle("sidecar:reconnect", async () => {
    if (!sidecar || engineActivating || engineUpdater?.recoveryRequired || isQuitting) return { ok: false };
    if (["connected", "connecting", "reconnecting"].includes(sidecar.getConnectionState())) return { ok: false };
    await sidecar.restart();
    return { ok: true };
  });

  ipcMain.handle("sidecar:getState", async () => {
    if (engineUpdater?.recoveryRequired) return "failed";
    if (engineActivating) return "reconnecting";
    return sidecar?.getConnectionState() ?? "disconnected";
  });

  ipcMain.handle("sidecar:getLogDir", async () => {
    return resolveDownanyLogDir(process.env, process.platform, app.getPath("home"));
  });

  ipcMain.handle("app:openPath", async (_evt, target: string) => {
    return shell.openPath(resolveOpenablePath(String(target || "")));
  });

  ipcMain.handle("app:showItemInFolder", async (_evt, target: string) => {
    shell.showItemInFolder(resolveOpenablePath(String(target || "")));
  });

  ipcMain.handle("app:selectDirectory", async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle("app:getNativeTheme", async () => {
    return nativeTheme.shouldUseDarkColors ? "dark" : "light";
  });

  ipcMain.handle("app:setThemeSource", async (_evt, mode: string) => {
    if (mode === "system" || mode === "light" || mode === "dark") {
      nativeTheme.themeSource = mode;
      syncWindowBackgrounds(
        BrowserWindow.getAllWindows(),
        mode,
        nativeTheme.shouldUseDarkColors,
      );
    }
  });

  ipcMain.handle("app:openSettings", async (_evt, focus?: string) => {
    const allowed = ["cookies", "network", "downloadTool", "download"] as const;
    showSettingsWindow(allowed.find((item) => item === focus));
  });

  ipcMain.handle("app:readClipboard", async () => {
    return clipboard.readText();
  });

  ipcMain.handle("app:quit", async () => {
    app.quit();
  });

  ipcMain.handle("app:checkUpdate", async () => {
    return checkForAppUpdates(app.getVersion());
  });

  ipcMain.handle("app:openExternal", async (_evt, target: string) => {
    const url = String(target || "").trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("仅允许打开 http(s) 链接");
    }
    await shell.openExternal(url);
  });

  ipcMain.handle("app:openExtractWindow", async (_evt, url: string) => {
    openExtractWindow(String(url || ""));
  });

  ipcMain.handle(
    "app:showTaskContextMenu",
    async (
      evt,
      template: Array<{ id: string; label: string; enabled?: boolean; type?: string; checked?: boolean }>,
    ) => {
      const win = BrowserWindow.fromWebContents(evt.sender);
      return new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (id: string | null) => {
          if (settled) return;
          settled = true;
          resolve(id);
        };
        const built = (template || []).map((item) => {
          if (item.type === "separator") {
            return { type: "separator" as const };
          }
          return {
            label: item.label,
            type: item.type === "radio" ? "radio" as const : "normal" as const,
            checked: item.checked,
            enabled: item.enabled !== false,
            click: () => finish(item.id),
          };
        });
        const menu = Menu.buildFromTemplate(built);
        menu.popup({
          window: win ?? undefined,
          callback: () => finish(null),
        });
      });
    },
  );

  ipcMain.handle("extract:locate", (event, id: string) => {
    if (event.sender !== getExtractWindow()?.webContents || typeof id !== "string") return false;
    return locateExtractMedia(id);
  });
  ipcMain.handle("extract:enqueue", (event, payload: { ids?: string[] }) => {
    if (event.sender !== getExtractWindow()?.webContents) return { ok: false, error: "无法加入下载" };
    const ids = Array.isArray(payload?.ids) ? payload.ids.filter(id => typeof id === "string").slice(0, 100) : [];
    return enqueueExtractMedia(ids, items => flushEnqueueItems(items, true));
  });
}

initializePrimaryInstance(gotLock, () => {
  void app.whenReady().then(async () => {
    const currentIcon = path.join(__dirname, "current-app-icon.png");
    if (process.platform === "darwin" && fs.existsSync(currentIcon)) app.dock?.setIcon(currentIcon);
    installLocalThumbnailProtocol();
    installThumbnailReferrerFix();
    registerIpc();
    installMenu();
    // 先启动 Sidecar（函数会同步创建 TelegramController），再创建窗口。
    // 窗口仍会立即加载，不会等待 90 秒握手超时；Telegram IPC 自己等待
    // 本次启动 promise，从而避免首次 render 的竞态。
    sidecarStartup = startSidecar();
    createWindow();
    startBridge();

    nativeTheme.on("updated", () => {
      syncWindowBackgrounds(
        BrowserWindow.getAllWindows(),
        nativeTheme.themeSource as WindowThemeSource,
        nativeTheme.shouldUseDarkColors,
      );
      broadcastAll(
        "app:nativeTheme",
        nativeTheme.shouldUseDarkColors ? "dark" : "light",
      );
    });

    try {
      await sidecarStartup;
    } catch (err) {
      writeStderr(`Sidecar 启动失败: ${String(err)}\n`);
      sidecarReady = false;
      broadcastState("failed");
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.on("before-quit", createQuitHandler(async () => {
  isQuitting = true;
  taskProgressRelay.dispose();
  await mediaWorkbench?.stop();
  if (mainWindow) saveWindowState(mainWindow);
  sidecarReady = false;
  clipboardWatcher.stop();
  tray.disable();
  stopBridge();
  await agentChat?.close();
  await engineUpdater?.stop();
  try {
    // Telegram worker 的 lease/终态写入必须先于 Sidecar shutdown，避免
    // 退出时把 sending 留成无主记录或丢掉最后一次状态提交。
    await telegramController?.stop();
  } catch (error) {
    writeStderr(`Telegram 停止失败: ${String(error)}\n`);
  }
  try {
    await sidecar?.stop();
  } catch (error) {
    writeStderr(`Sidecar 停止失败: ${String(error)}\n`);
  }
}, () => app.quit(), () => writeStderr("应用退出清理失败\n")));
