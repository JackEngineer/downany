/** User-facing routes for the real release gate; the 0.3.0 binary cannot be patched. */
function usesWorkbench(version) {
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version ?? "");
  if (!parts) throw new Error("Release-gate desktop UI requires a verified app version");
  const [major, minor, patch] = parts.slice(1).map(Number);
  return major > 0 || minor > 3 || (minor === 3 && patch >= 17);
}

const exact = (name) => ({ name, exact: true });
const legacyInput = (page) => page.getByRole("textbox", exact("添加下载链接"));
const composeButton = (page) => page.locator(".current-toolbar").getByRole("button", exact("新建下载"));
const taskRow = (page, taskId) => page.locator(`#task-${taskId}`);

export function releaseDesktopUi(page, version) {
  const workbench = usesWorkbench(version);
  const chooseAllTasks = () => (workbench
    ? page.getByRole("navigation", exact("任务筛选")).getByRole("button", { name: /^全部任务\s*\d*$/ })
    : page.getByRole("button", { name: /^全部 \d+$/ })).click();

  return {
    async waitForReady() {
      if (workbench) {
        await composeButton(page).waitFor({ state: "visible" });
        return;
      }
      await legacyInput(page).waitFor({ state: "visible" });
      await page.waitForFunction(() => !document.querySelector('input[aria-label="添加下载链接"]')?.disabled);
    },
    async submitUrl(url) {
      if (!workbench) {
        const input = legacyInput(page);
        await input.fill(url);
        await input.press("Enter");
        return;
      }
      await composeButton(page).click();
      const dialog = page.getByRole("dialog", exact("新建下载"));
      await dialog.getByRole("textbox", exact("视频或网页链接")).fill(url);
      await dialog.getByRole("button", exact("解析链接")).click();
      await dialog.getByRole("button", exact("开始下载")).click();
      // The new dialog stays open after submission. Its success acknowledgement
      // and close are user actions; enqueue evidence must still come from the task.
      await dialog.getByRole("button", exact("返回工作台")).click();
      await dialog.waitFor({ state: "hidden" });
    },
    async showCompletedRow(taskId) {
      await chooseAllTasks();
      await taskRow(page, taskId).getByText("已完成", { exact: true }).waitFor({ timeout: 15_000 });
    },
    async taskControl(taskId, name) {
      const row = taskRow(page, taskId);
      if (!workbench) return row.getByRole("button", exact(name));
      await chooseAllTasks();
      await row.click();
      const detail = page.getByRole("main", exact("任务详情"));
      if (name === "打开" || name === "重试") {
        await detail.getByRole("button", exact("更多操作")).click();
        return page.locator(`#task-actions-menu-${taskId}`).getByRole("menuitem", exact(name));
      }
      return detail.getByRole("button", exact(name));
    },
  };
}
