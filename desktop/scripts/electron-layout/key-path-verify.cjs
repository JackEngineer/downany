const path = require("node:path");
const { assert, waitFor } = require("./verification-utils.cjs");
const { createFixtureSnapshot } = require("./fixture.cjs");

function assertActionable(action) {
  const { rect, viewport } = action;
  assert(action.enabled && action.hit, `关键操作不可用: ${action.name}`, action);
  assert(rect.width >= 20 && rect.height >= 20 && rect.left >= 0 && rect.top >= 0 &&
    rect.right <= viewport.width + 0.5 && rect.bottom <= viewport.height + 0.5,
  `关键操作被裁切: ${action.name}`, action);
  assert(viewport.scrollWidth <= viewport.clientWidth + 1, "关键路径出现横向溢出", action);
  assert(action.overflowingContainers.length === 0, "关键容器需要横向滚动", action);
}

async function inspectAction(win, selector, name, click = false) {
  const action = await win.webContents.executeJavaScript(`(async () => {
    const target = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
      (node) => (node.getAttribute("aria-label") || node.textContent || "").trim() === ${JSON.stringify(name)},
    );
    if (!(target instanceof HTMLElement)) throw new Error(${JSON.stringify(`找不到操作: ${name}`)});
    target.scrollIntoView({ block: "center", inline: "nearest" });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = target.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const shell = document.querySelector(".settings-shell");
    const value = {
      name: ${JSON.stringify(name)}, enabled: !target.disabled && target.getAttribute("aria-disabled") !== "true",
      overflowingContainers: [...document.querySelectorAll(".settings-shell, .settings-tabs, .current-toolbar, .current-task-table, .current-inspector, .new-download-dialog, .wb-full-view")]
        .filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.className),
      hit: hit === target || target.contains(hit),
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      viewport: { width: innerWidth, height: innerHeight, clientWidth: document.documentElement.clientWidth,
        scrollWidth: Math.max(document.documentElement.scrollWidth, shell?.scrollWidth || 0) },
    };
    if (${JSON.stringify(click)}) target.click();
    return value;
  })()`, true);
  assertActionable(action);
  return action;
}

async function english(win) {
  await win.webContents.executeJavaScript(`localStorage.setItem("downany.locale", "en");
    window.dispatchEvent(new StorageEvent("storage", { key: "downany.locale" }));`, true);
}

async function verifyKeyPaths(win, harness) {
  // Outer Windows minimum sizes, including the native frame, not just CSS width.
  win.setSize(760, 560);
  await english(win);
  await waitFor(win, 'document.querySelector(".wb-new-download")?.textContent.trim() === "New download"', "英文新建下载");
  const actions = [];
  actions.push(await inspectAction(win, ".wb-new-download", "New download"));
  actions.push(await inspectAction(win, ".wb-global-nav button", "搜索"));
  actions.push(await inspectAction(win, ".current-settings", "设置"));
  const base = createFixtureSnapshot(harness.tempDir).tasks[0];
  for (const task of [
    { ...base, id: "key-failed", title: "我的失败任务", status: "failed", error_code: "network", queue_order: -2 },
    { ...base, id: "key-group", title: "我的视频", status: "paused", group_id: "key-group", group_title: "我的合集", queue_order: -1 },
  ]) win.webContents.send("layout-fixture:event", { event: "task.created", payload: { task } });
  await waitFor(win, 'document.querySelector("#task-key-failed")', "失败任务");
  actions.push(await inspectAction(win, "#task-key-failed", "选择任务 我的失败任务", true));
  await waitFor(win, 'document.querySelector(".current-inspector .notice.error")', "任务失败恢复");
  actions.push(await inspectAction(win, ".current-inspector .action-row > button", "Retry"));
  actions.push(await inspectAction(win, ".current-inspector .task-actions-menu button", "More actions", true));
  await waitFor(win, 'document.querySelector(".task-actions-menu__panel")', "任务菜单");
  actions.push(await inspectAction(win, ".task-actions-menu__panel button", "Recognize page"));
  actions.push(await inspectAction(win, ".task-actions-menu__panel button", "Network settings"));
  await inspectAction(win, ".current-inspector .task-actions-menu button", "More actions", true);

  actions.push(await inspectAction(win, ".wb-global-nav button", "合集", true));
  await waitFor(win, 'document.querySelector(".playlist-group-actions .wb-group-menu")', "合集操作");
  actions.push(await inspectAction(win, ".wb-group-menu summary", "更多合集操作 我的合集", true));
  actions.push(await inspectAction(win, ".playlist-group-actions button", "Resume"));
  actions.push(await inspectAction(win, ".playlist-group-actions button", "Delete", true));
  await waitFor(win, 'document.querySelector(".playlist-group-delete")', "合集删除确认");
  assert(await win.webContents.executeJavaScript('document.activeElement?.textContent.trim() === "Back"',true), "删除确认未将焦点移到安全返回操作");
  actions.push(await inspectAction(win, ".playlist-group-delete button", "Confirm deletion"));
  assert(await win.webContents.executeJavaScript('!document.querySelector(".wb-group-menu[open]")', true), "确认删除时合集菜单仍遮挡页面");
  await harness.capture("collection-confirm");
  actions.push(await inspectAction(win, ".playlist-group-delete button", "Back", true));
  await waitFor(win, 'document.activeElement?.matches(".wb-group-menu summary")', "返回合集菜单焦点");

  await inspectAction(win, ".wb-new-download", "New download", true);
  await waitFor(win, 'document.querySelector(".new-download-dialog[open]")', "新建下载对话框");
  await win.webContents.executeJavaScript(`(() => {
    const input = document.querySelector('.new-download-dialog textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "http://127.0.0.1/layout-video.mp4");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`, true);
  await waitFor(win, 'document.querySelector(".new-download-dialog textarea")?.value.includes("layout-video")', "添加链接");
  actions.push(await inspectAction(win, ".new-download-dialog button", "解析链接", true));
  await waitFor(win, 'document.querySelector(".nd-result-list")?.textContent.includes("Layout video")', "下载确认");
  actions.push(await inspectAction(win, ".nd-footer button", "开始下载"));
  actions.push(await inspectAction(win, ".nd-footer button", "稍后再说", true));
  await waitFor(win, '!document.querySelector(".new-download-dialog[open]")', "关闭下载确认");

  // Load the real settings entry with the same isolated preload; no installed app.
  win.setSize(540, 480);
  await win.loadFile(path.join(__dirname, "..", "..", "dist", "settings.html"));
  await english(win);
  await waitFor(win, 'document.querySelector(".settings-tabs button")?.textContent.trim() === "Downloads"', "英文设置导航");
  for (const name of ["Downloads", "Format & subtitles", "Appearance & behavior", "Account & network", "Telegram", "Advanced", "About & maintenance"]) {
    actions.push(await inspectAction(win, ".settings-tabs button", name, true));
    await waitFor(win, `document.querySelector(".settings-page-header h2")?.textContent.trim() === ${JSON.stringify(name)}`, `设置分类 ${name}`);
  }
  await inspectAction(win, ".settings-tabs button", "Downloads", true);
  await waitFor(win, 'document.querySelector("#settings-content")?.textContent.includes("Choose…")', "下载位置设置");
  actions.push(await inspectAction(win, ".settings-control button", "Choose…"));
  await inspectAction(win, ".settings-tabs button", "About & maintenance", true);
  await waitFor(win, 'document.querySelector("#settings-content")?.textContent.includes("Export diagnostics")', "更新与诊断设置");
  actions.push(await inspectAction(win, ".settings-control button", "Check app updates"));
  actions.push(await inspectAction(win, ".settings-control button", "Export diagnostics"));
  assert(harness.requests.filter(item => item.method === "download.parseUrls").length === 1, "解析请求没有按预期执行一次", harness.requests);
  assert(!harness.requests.some(item => ["download.createTasks", "download.removeGroup"].includes(item.method)), "只验收确认与取消，不应创建或删除任务", harness.requests);
  return { locale: "en", outerMain: [760, 560], outerSettings: [540, 480], actions };
}

module.exports = { assertActionable, inspectAction, verifyKeyPaths };
