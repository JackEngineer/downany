import assert from "node:assert/strict";
import test from "node:test";
import { releaseDesktopUi } from "./release_gate_desktop_ui.mjs";

function tracingPage() {
  const calls = [];
  function locator(scope) {
    const record = (name) => async (arg) => { calls.push([scope, name, arg]); };
    return {
      getByRole: (role, { name }) => locator(`${scope}/${role}:${name}`),
      getByText: (name) => locator(`${scope}/text:${name}`),
      locator: (selector) => locator(`${scope}/${selector}`),
      click: record("click"), fill: record("fill"), press: record("press"),
      waitFor: record("waitFor"), waitForFunction: record("waitForFunction"),
    };
  }
  return { page: locator("page"), calls };
}

test("historical 0.3.0 still submits through the original textbox and uses row controls", async () => {
  const { page, calls } = tracingPage();
  const ui = releaseDesktopUi(page, "0.3.0");
  await ui.waitForReady();
  await ui.submitUrl("http://127.0.0.1/test");
  await (await ui.taskControl("staged", "暂停")).click();
  await ui.showCompletedRow("staged");
  assert.deepEqual(calls.map(([scope, method]) => [scope, method]), [
    ["page/textbox:添加下载链接", "waitFor"], ["page", "waitForFunction"],
    ["page/textbox:添加下载链接", "fill"], ["page/textbox:添加下载链接", "press"],
    ["page/#task-staged/button:暂停", "click"], ["page/button:/^全部 \\d+$/", "click"],
    ["page/#task-staged/text:已完成", "waitFor"],
  ]);
});

test("0.3.17 uses the real new-download dialog in order before selecting the task's detail action", async () => {
  const { page, calls } = tracingPage();
  const ui = releaseDesktopUi(page, "0.3.17");
  await ui.waitForReady();
  await ui.submitUrl("http://127.0.0.1/test");
  await (await ui.taskControl("staged", "继续")).click();
  await (await ui.taskControl("staged", "打开")).waitFor({ state: "visible" });
  await ui.showCompletedRow("staged");
  const filter = "page/navigation:任务筛选/button:/^全部任务\\s*\\d*$/";
  assert.deepEqual(calls.map(([scope, method]) => [scope, method]), [
    ["page/.current-toolbar/button:新建下载", "waitFor"], ["page/.current-toolbar/button:新建下载", "click"],
    ["page/dialog:新建下载/textbox:视频或网页链接", "fill"], ["page/dialog:新建下载/button:解析链接", "click"],
    ["page/dialog:新建下载/button:开始下载", "click"], ["page/dialog:新建下载/button:返回工作台", "click"],
    ["page/dialog:新建下载", "waitFor"],
    [filter, "click"], ["page/#task-staged", "click"], ["page/main:任务详情/button:继续", "click"],
    [filter, "click"], ["page/#task-staged", "click"], ["page/main:任务详情/button:更多操作", "click"],
    ["page/#task-actions-menu-staged/menuitem:打开", "waitFor"],
    [filter, "click"], ["page/#task-staged/text:已完成", "waitFor"],
  ]);
});

test("missing or invalid versions cannot silently select an unrelated layout", () => {
  assert.throws(() => releaseDesktopUi({}, undefined), /verified app version/);
  assert.throws(() => releaseDesktopUi({}, "malformed"), /verified app version/);
});
