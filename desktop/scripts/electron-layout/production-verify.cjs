const fs = require("node:fs");
const path = require("node:path");

const { assert, waitFor } = require("./verification-utils.cjs");
const { verifyKeyPaths, inspectAction } = require("./key-path-verify.cjs");

const VIEWPORT_WIDTH = 760;
const PRODUCTION_SMALL_HEIGHT = 560;
const PRODUCTION_CONSTRAINED_HEIGHT = 400;
const PRODUCTION_LARGE_WIDTH = 1120;
const PRODUCTION_LARGE_HEIGHT = 760;

function assertOpaqueRgb(color, expected, message, details) {
  const match = color.match(
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/,
  );
  const channels = match ? match.slice(1, 4).map(Number) : [];
  const alpha = match?.[4] === undefined ? 1 : Number(match[4]);
  assert(
    channels.length === 3 &&
      channels.every((channel, index) => channel === expected[index]) &&
      alpha === 1,
    message,
    details,
  );
}

async function inspectProductionGeometry(win) {
  return win.webContents.executeJavaScript(`(() => {
    const rectOf = element => { const r = element.getBoundingClientRect(); return {
      left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width, height:r.height,
    }; };
    const shell = document.querySelector(".current-shell");
    const list = document.querySelector(".current-task-table .task-list");
    const inspector = document.querySelector(".current-inspector");
    return {
      entryPath:location.pathname, fixturePreload:window.api?.__layoutFixture === true,
      platform:window.api?.platform, shellPresent:Boolean(shell), taskListPresent:Boolean(list),
      inspectorPresent:Boolean(inspector), galleryPresent:Boolean(document.querySelector(".design-system-gallery")),
      viewport:{width:innerWidth,height:innerHeight,clientWidth:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth},
      regions:[...document.querySelectorAll(".current-sidebar,.current-task-table,.current-inspector,.wb-new-download")].map(rectOf),
      rows:[...(list?.querySelectorAll(".task-row") ?? [])].map(rectOf),
      rowIds:[...(list?.querySelectorAll(".task-row") ?? [])].map(row=>row.id),
      scrolling:{list:list && getComputedStyle(list).overflowY,inspector:inspector && getComputedStyle(inspector).overflowY},
    };
  })()`,true);
}

function assertProductionGeometry(geometry, width, height) {
  assert(geometry.entryPath.endsWith("/index.html"), "生产验收没有加载 index.html", geometry);
  assert(geometry.fixturePreload, "生产验收没有接入隔离 preload fixture", geometry);
  assert(geometry.shellPresent && geometry.taskListPresent && geometry.inspectorPresent, "生产入口没有渲染真实工作台与详情", geometry);
  assert(!geometry.galleryPresent, "生产验收错误加载了 Gallery", geometry);
  assert(geometry.viewport.width === width && geometry.viewport.height === height, "生产视口尺寸不匹配", geometry);
  assert(geometry.viewport.scrollWidth <= geometry.viewport.clientWidth, "生产布局产生横向溢出", geometry);
  assert(geometry.rows.length === 6, "真实任务列表未渲染全部 fixture 任务", geometry);
  assert(new Set(geometry.rowIds).size === 6, "fixture 任务出现重复", geometry);
  assert(geometry.regions.length === 4 && geometry.regions.every(r => r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= width + .5 && r.top >= 0 && r.bottom <= height + .5), "主区域被裁切或超出视口", geometry);
  assert(geometry.rows.every(r => r.left >= 0 && r.right <= width + .5 && r.width > 0 && r.height > 0), "任务行超出视口", geometry);
  assert(Object.values(geometry.scrolling).every(v => v === "auto"), "任务列表与详情未保留独立滚动", geometry);
}

async function selectTask(win, id) {
  await win.webContents.executeJavaScript(`(() => {
    const task = document.getElementById(${JSON.stringify("task-" + id)});
    if (!task) throw Error("找不到任务");
    task.click();
  })()`,true);
  await waitFor(win, `document.getElementById(${JSON.stringify("task-" + id)})?.getAttribute("aria-current") === "true"`, "选中任务详情");
}

async function openProductionMenu(win, bannerSelector) {
  return win.webContents.executeJavaScript(
    `(() => {
      const trigger = document.querySelector(
        ${JSON.stringify(`${bannerSelector} .task-actions-menu button[aria-label="更多操作"]`)},
      );
      if (!(trigger instanceof HTMLButtonElement)) {
        throw new Error(${JSON.stringify(`找不到 ${bannerSelector} 的更多操作按钮`)});
      }
      const waitTwoFrames = (callback) => {
        requestAnimationFrame(() => requestAnimationFrame(callback));
      };
      const inspect = (resolve) => {
        const menu = document.body.querySelector(
          ':scope > .task-actions-menu__panel[role="menu"]',
        );
        const menuRect = menu?.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();
        resolve({
          trigger: {
            left: triggerRect.left,
            top: triggerRect.top,
            right: triggerRect.right,
            bottom: triggerRect.bottom,
          },
          menu: menuRect
            ? {
                parentIsBody: menu.parentElement === document.body,
                taskId: menu.dataset.taskId,
                placement: menu.dataset.placement,
                position: getComputedStyle(menu).position,
                visibility: getComputedStyle(menu).visibility,
                left: menuRect.left,
                top: menuRect.top,
                right: menuRect.right,
                bottom: menuRect.bottom,
                height: menuRect.height,
                clientHeight: menu.clientHeight,
                scrollHeight: menu.scrollHeight,
                maxHeight: getComputedStyle(menu).maxHeight,
              }
            : null,
        });
      };
      return new Promise((resolve) => {
        const expanded = document.querySelector(
          '.task-actions-menu button[aria-expanded="true"]',
        );
        if (expanded === trigger) {
          waitTwoFrames(() => inspect(resolve));
          return;
        }
        const openTarget = () => {
          trigger.click();
          waitTwoFrames(() => inspect(resolve));
        };
        if (expanded instanceof HTMLButtonElement) {
          expanded.click();
          waitTwoFrames(openTarget);
          return;
        }
        openTarget();
      });
    })()`,
    true,
  );
}

function assertProductionMenu(
  menu,
  expectedPlacement,
  viewportWidth = VIEWPORT_WIDTH,
  viewportHeight = PRODUCTION_SMALL_HEIGHT,
) {
  assert(menu.menu?.parentIsBody, "生产任务菜单没有 Portal 到 body", menu);
  assert(menu.menu?.position === "fixed", "生产任务菜单不是 fixed overlay", menu);
  assert(menu.menu?.visibility === "visible", "生产任务菜单不可见", menu);
  assert(menu.menu?.placement === expectedPlacement, `生产任务菜单没有向${expectedPlacement === "top" ? "上" : "下"}定位`, menu);
  assert(
    menu.menu &&
      menu.menu.left >= 0 &&
      menu.menu.top >= 0 &&
      menu.menu.right <= viewportWidth &&
      menu.menu.bottom <= viewportHeight,
    "生产任务菜单超出小视口",
    menu,
  );
  if (expectedPlacement === "top") {
    assert(menu.menu.bottom <= menu.trigger.top, "向上菜单与触发器重叠", menu);
  } else {
    assert(menu.menu.top >= menu.trigger.bottom, "向下菜单与触发器重叠", menu);
  }
}

async function inspectProductionPseudoState(win, forcedPseudoClasses) {
  const targetSelector =
    ".design-system-gallery__product-queue > .media-task-banner:nth-child(3) .media-task-banner__primary-action";
  if (!win.webContents.debugger.isAttached()) {
    win.webContents.debugger.attach("1.3");
    await win.webContents.debugger.sendCommand("DOM.enable");
    await win.webContents.debugger.sendCommand("CSS.enable");
  }
  const documentNode = await win.webContents.debugger.sendCommand(
    "DOM.getDocument",
  );
  const targetNode = await win.webContents.debugger.sendCommand(
    "DOM.querySelector",
    { nodeId: documentNode.root.nodeId, selector: targetSelector },
  );
  assert(targetNode.nodeId > 0, "无法定位生产亮图媒体动作按钮");
  await win.webContents.debugger.sendCommand("CSS.forcePseudoState", {
    nodeId: targetNode.nodeId,
    forcedPseudoClasses,
  });
  return win.webContents.executeJavaScript(
    `new Promise((resolve) => {
      requestAnimationFrame(() => setTimeout(() => {
        const action = document.querySelector(${JSON.stringify(targetSelector)});
        if (!(action instanceof HTMLButtonElement)) {
          throw new Error("找不到生产亮图媒体动作按钮");
        }
        const style = getComputedStyle(action);
        resolve({
          pseudo: ${JSON.stringify(forcedPseudoClasses)},
          backgroundColor: style.backgroundColor,
          backdropFilter: style.backdropFilter,
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineColor: style.outlineColor,
          boxShadow: style.boxShadow,
        });
      }, 100));
    })`,
    true,
  );
}

async function inspectProductionMediaStates(win) {
  await win.webContents.executeJavaScript(
    `(() => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.dataset.reduceTransparency = "true";
      const action = document.querySelector(
        ".design-system-gallery__product-queue > .media-task-banner:nth-child(3) .media-task-banner__primary-action",
      );
      if (!(action instanceof HTMLButtonElement)) {
        throw new Error("找不到生产亮图媒体动作按钮");
      }
      action.focus();
    })()`,
    true,
  );
  const normal = await inspectProductionPseudoState(win, []);
  const hover = await inspectProductionPseudoState(win, ["hover"]);
  const active = await inspectProductionPseudoState(win, ["hover", "active"]);
  const focus = await inspectProductionPseudoState(win, ["focus", "focus-visible"]);
  return { normal, hover, active, focus };
}

function assertProductionMediaStates(states) {
  const expectedBackgrounds = {
    normal: [24, 28, 34],
    hover: [32, 38, 48],
    active: [17, 21, 26],
  };
  for (const state of ["normal", "hover", "active"]) {
    assertOpaqueRgb(
      states[state].backgroundColor,
      expectedBackgrounds[state],
      `减少透明的 ${state} 状态不是不透明实底`,
      states,
    );
    assert(states[state].backdropFilter === "none", `减少透明的 ${state} 状态仍启用模糊`, states);
  }
  assert(states.focus.outlineStyle === "solid", "生产媒体动作缺少实线外焦点环", states);
  assert(states.focus.outlineWidth === "2px", "生产媒体动作外焦点环宽度错误", states);
  assert(states.focus.outlineColor === "rgb(47, 134, 204)", "生产媒体动作外焦点环颜色错误", states);
  assert(states.focus.boxShadow.includes("rgb(11, 13, 16)"), "生产媒体动作缺少深色内焦点环", states);
  assert(states.focus.boxShadow.includes("inset"), "生产媒体动作 focus 冲掉了内高光", states);
  assert(states.focus.backdropFilter === "none", "减少透明的 focus 状态仍启用模糊", states);
}

async function openNetworkSearchWorkspace(win) {
  await win.webContents.executeJavaScript(`(() => {
    const trigger = [...document.querySelectorAll(".wb-global-nav button")].find(b => b.textContent.trim() === "搜索");
    if (!trigger) throw Error("找不到搜索入口");
    trigger.click();
  })()`,true);
  await waitFor(win, 'document.querySelector(".wb-search-view > .wb-search-workspace") && !document.querySelector(".current-task-table") && !document.querySelector(".current-inspector")', "独立网络搜索工作区");
}

async function submitFixtureNetworkSearch(win) {
  const submitResult = await win.webContents.executeJavaScript(
    `(() => {
      const input = document.querySelector(
        '.wb-unified-search input[aria-label="搜索网络视频"]',
      );
      const form = input?.closest("form");
      const submit = form?.querySelector('button[type="submit"]');
      if (!(input instanceof HTMLInputElement) ||
          !(form instanceof HTMLFormElement) ||
          !(submit instanceof HTMLButtonElement)) {
        return {
          inputFound: input instanceof HTMLInputElement,
          formFound: form instanceof HTMLFormElement,
          submitFound: submit instanceof HTMLButtonElement,
        };
      }
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setValue?.call(input, "AI workflow");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      form.requestSubmit(submit);
      return { inputFound: true, formFound: true, submitFound: true };
    })()`,
    true,
  );
  assert(
    submitResult.inputFound && submitResult.formFound && submitResult.submitFound,
    "网络搜索表单不完整",
    submitResult,
  );
  await waitFor(
    win,
    'document.querySelectorAll(".wb-video-result").length === 12 && document.querySelector(".wb-results-title")?.textContent?.includes("12 个结果")',
    "网络搜索快速结果",
  );
}

async function inspectNetworkSearchGeometry(win) {
  return win.webContents.executeJavaScript(
    `(() => {
      const main = document.querySelector(".wb-search-view");
      const workspace = document.querySelector(".wb-search-workspace");
      const header = document.querySelector(".wb-unified-search");
      const body = document.querySelector(".wb-search-results");
      const list = document.querySelector(".wb-video-results");
      const rows = [...document.querySelectorAll(".wb-video-result")];
      const controls = [...document.querySelectorAll(
        ".wb-unified-search button, .wb-unified-search input, .wb-unified-search select",
      )];
      if (!(main instanceof HTMLElement) ||
          !(workspace instanceof HTMLElement) ||
          !(header instanceof HTMLElement) ||
          !(body instanceof HTMLElement)) {
        throw new Error("网络搜索工作区结构不完整");
      }
      const rectOf = (element) => {
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      };
      return {
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
        },
        main: {
          ...rectOf(main),
          clientHeight: main.clientHeight,
          scrollHeight: main.scrollHeight,
          overflowY: getComputedStyle(main).overflowY,
        },
        header: rectOf(header),
        controlRects: controls.map(rectOf),
        rowRects: rows.map(rectOf),
        nestedOverflowY: {
          workspace: getComputedStyle(workspace).overflowY,
          body: getComputedStyle(body).overflowY,
          list: list instanceof HTMLElement
            ? getComputedStyle(list).overflowY
            : "visible",
        },
      };
    })()`,
    true,
  );
}

function assertNetworkSearchGeometry(geometry, expectedColumns) {
  assert(
    geometry.viewport.scrollWidth <= geometry.viewport.clientWidth,
    "网络搜索产生页面级横向溢出",
    geometry,
  );
  assert(geometry.rowRects.length === 12, "网络搜索没有呈现全部结果", geometry);
  assert(
    geometry.controlRects.every(
      (rect) =>
        rect.left >= 0 &&
        rect.right <= geometry.viewport.width &&
        rect.top >= geometry.main.top &&
        rect.bottom <= geometry.viewport.height,
    ),
    "网络搜索主控件超出首屏",
    geometry,
  );
  assert(geometry.main.overflowY === "auto", "主工作区不是唯一滚动容器", geometry);
  assert(
    Object.values(geometry.nestedOverflowY).every(
      (overflow) => overflow === "visible",
    ),
    "网络结果内部形成了第二滚动区",
    geometry,
  );
  const first = geometry.rowRects[0];
  const columns = geometry.rowRects.filter(r => Math.abs(r.top - first.top) < 1).length;
  assert(columns === expectedColumns, "搜索结果列数不匹配", { expectedColumns, columns, geometry });
  const second = geometry.rowRects[1];
  if (expectedColumns > 1) {
    assert(
      Math.abs(first.top - second.top) < 1 && second.left > first.left,
      "结果没有形成多列布局",
      geometry,
    );
  } else {
    assert(
      second.top > first.top && Math.abs(second.left - first.left) < 1,
      "窄视口没有保持单列结果布局",
      geometry,
    );
  }
}

async function inspectStickySearchHeader(win) {
  return win.webContents.executeJavaScript(
    `new Promise((resolve) => {
      const main = document.querySelector(".wb-search-view");
      const header = document.querySelector(".wb-unified-search");
      if (!(main instanceof HTMLElement) || !(header instanceof HTMLElement)) {
        throw new Error("找不到网络搜索滚动结构");
      }
      main.scrollTop = Math.min(180, main.scrollHeight - main.clientHeight);
      main.dispatchEvent(new Event("scroll", { bubbles: true }));
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve({
          mainTop: main.getBoundingClientRect().top + parseFloat(getComputedStyle(main).paddingTop),
          headerTop: header.getBoundingClientRect().top,
          scrollTop: main.scrollTop,
        });
      }));
    })`,
    true,
  );
}

async function returnToDownloadList(win) {
  await win.webContents.executeJavaScript(`document.querySelector('.wb-filter-strip button[title="全部任务"]').click()`,true);
  await waitFor(win, 'document.querySelector(".current-task-table") && document.querySelector(".current-inspector") && !document.querySelector(".wb-search-workspace")', "返回任务列表");
}

async function verifyNetworkSearchWorkspace(win, screenshotPath) {
  await openNetworkSearchWorkspace(win);
  const initial = await inspectNetworkSearchGeometry(win);
  assert(initial.rowRects.length === 0, "初始搜索工作区出现了旧结果", initial);

  await submitFixtureNetworkSearch(win);
  const large = await inspectNetworkSearchGeometry(win);
  assertNetworkSearchGeometry(large, 3);
  await win.webContents.executeJavaScript('document.querySelector(".wb-video-result .wb-result-title").focus()',true);
  const keyboardAdd = await inspectAction(win,".wb-video-result:first-child .wb-result-add","加入下载");

  let savedScreenshot = "";
  if (screenshotPath) {
    await win.webContents.executeJavaScript(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      true,
    );
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    fs.writeFileSync(screenshotPath, (await win.capturePage()).toPNG());
    savedScreenshot = screenshotPath;
  }

  const sticky = await inspectStickySearchHeader(win);
  assert(sticky.scrollTop > 0, "结果数量不足以验证主滚动", sticky);
  assert(
    Math.abs(sticky.headerTop - sticky.mainTop) < 1,
    "滚动后搜索栏没有固定在主工作区顶部",
    sticky,
  );

  await returnToDownloadList(win);
  return { initial, large, sticky, keyboardAdd, screenshotPath: savedScreenshot };
}

async function inspectCurrentActionStates(win) {
  const selector = ".wb-new-download";
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = "light";
    document.documentElement.dataset.reduceTransparency = "true";
    document.querySelector(${JSON.stringify(selector)}).focus()`,true);
  if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach("1.3");
  await win.webContents.debugger.sendCommand("DOM.enable");
  await win.webContents.debugger.sendCommand("CSS.enable");
  const documentNode = await win.webContents.debugger.sendCommand("DOM.getDocument");
  const node = await win.webContents.debugger.sendCommand("DOM.querySelector",{nodeId:documentNode.root.nodeId,selector});
  assert(node.nodeId > 0,"Current 主操作不存在");
  const states = {};
  for (const [name, pseudo] of Object.entries({normal:[],hover:["hover"],active:["hover","active"],focus:["focus","focus-visible"]})) {
    await win.webContents.debugger.sendCommand("CSS.forcePseudoState",{nodeId:node.nodeId,forcedPseudoClasses:pseudo});
    states[name] = await win.webContents.executeJavaScript(`new Promise(resolve => setTimeout(() => {
      const style = getComputedStyle(document.querySelector(${JSON.stringify(selector)}));
      resolve({backgroundColor:style.backgroundColor,backdropFilter:style.backdropFilter,outlineStyle:style.outlineStyle,outlineWidth:style.outlineWidth,outlineColor:style.outlineColor});
    },200))`,true);
    assert(states[name].backdropFilter === "none", "减少透明的 Current 主操作仍启用模糊",states);
    assertOpaqueRgb(states[name].backgroundColor,name === "normal" || name === "focus" ? [47,95,234] : [35,75,192],"Current 主操作没有使用不透明品牌实底",states);
  }
  assert(states.focus.outlineStyle === "solid" && states.focus.outlineWidth === "2px" && states.focus.outlineColor === "rgb(35, 75, 192)","Current 主操作缺少品牌可见焦点环",states);
  await win.webContents.debugger.sendCommand("CSS.forcePseudoState",{nodeId:node.nodeId,forcedPseudoClasses:[]});
  return states;
}

async function verifyProductionPath(harness, options = {}) {
  const win = await harness.open(VIEWPORT_WIDTH, PRODUCTION_SMALL_HEIGHT);
  await waitFor(win, 'window.api?.__layoutFixture === true && document.querySelectorAll(".current-task-table .task-row").length === 6', "生产 Current 工作台");
  await selectTask(win,"layout-pending");
  const small = await inspectProductionGeometry(win);
  assertProductionGeometry(small,VIEWPORT_WIDTH,PRODUCTION_SMALL_HEIGHT);

  const currentActionStates = await inspectCurrentActionStates(win);
  const triggerSelector = ".current-inspector";
  const brightMenu = await openProductionMenu(win, triggerSelector);
  assertProductionMenu(brightMenu,"top");
  assert(brightMenu.menu.taskId === "layout-pending", "菜单任务与详情不一致",brightMenu);

  await harness.resize(VIEWPORT_WIDTH,PRODUCTION_CONSTRAINED_HEIGHT);
  // Bring the real inspector trigger into view in the independently scrollable detail pane.
  await win.webContents.executeJavaScript(`document.querySelector('.current-inspector .task-actions-menu button').scrollIntoView({block:"center"})`,true);
  const pendingMenu = await openProductionMenu(win,triggerSelector);
  assertProductionMenu(pendingMenu,"top",VIEWPORT_WIDTH,PRODUCTION_CONSTRAINED_HEIGHT);
  assert(pendingMenu.menu.scrollHeight > pendingMenu.menu.clientHeight,"受限视口没有形成可验证的菜单滚动区",pendingMenu);

  await harness.resize(PRODUCTION_LARGE_WIDTH,PRODUCTION_LARGE_HEIGHT);
  await win.webContents.executeJavaScript('document.querySelector(".current-inspector").scrollTop = 0',true);
  const large = await inspectProductionGeometry(win);
  assertProductionGeometry(large,PRODUCTION_LARGE_WIDTH,PRODUCTION_LARGE_HEIGHT);
  const expandedMenu = await openProductionMenu(win,triggerSelector);
  assertProductionMenu(expandedMenu,"bottom",PRODUCTION_LARGE_WIDTH,PRODUCTION_LARGE_HEIGHT);
  assert(expandedMenu.menu.height > pendingMenu.menu.height,"扩容后菜单仍被旧 maxHeight 压缩",{pendingMenu,expandedMenu});

  await harness.resize(VIEWPORT_WIDTH,PRODUCTION_SMALL_HEIGHT);
  await selectTask(win,"layout-bright");
  await openProductionMenu(win,triggerSelector);
  const offscreen = await win.webContents.executeJavaScript(`new Promise(resolve => {
    const main = document.querySelector(".current-inspector");
    main.scrollTop = main.scrollHeight;
    main.dispatchEvent(new Event("scroll",{bubbles:true}));
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const r = main.querySelector('.task-actions-menu button').getBoundingClientRect();
      resolve({menuOpen:Boolean(document.querySelector(".task-actions-menu__panel")),triggerTop:r.top,triggerBottom:r.bottom,clipTop:main.getBoundingClientRect().top,scrollTop:main.scrollTop});
    }));
  })`,true);
  assert(offscreen.triggerBottom <= offscreen.clipTop,"滚动后触发器没有完全离开详情可见区域",offscreen);
  assert(!offscreen.menuOpen,"触发器离开视口后菜单仍打开",offscreen);

  await harness.resize(PRODUCTION_LARGE_WIDTH,PRODUCTION_LARGE_HEIGHT);
  const networkSearch = await verifyNetworkSearchWorkspace(win,options.networkSearchScreenshotPath);
  await harness.resize(VIEWPORT_WIDTH,PRODUCTION_SMALL_HEIGHT);
  await openNetworkSearchWorkspace(win);
  await submitFixtureNetworkSearch(win);
  const narrowNetworkSearch = await inspectNetworkSearchGeometry(win);
  assertNetworkSearchGeometry(narrowNetworkSearch,2);
  const narrowSticky = await inspectStickySearchHeader(win);
  assert(narrowSticky.scrollTop > 0 && Math.abs(narrowSticky.headerTop - narrowSticky.mainTop) < 1,"窄窗口滚动后搜索栏不可用",narrowSticky);
  await harness.capture("search-sticky");
  await returnToDownloadList(win);
  await harness.capture("current-tasks");
  const keyPaths = await verifyKeyPaths(win,harness);
  assert(harness.rendererErrors.length === 0,"生产验收出现 Renderer 错误",harness.rendererErrors);
  return {small,large,pendingMenu,brightMenu,expandedMenu,offscreen,networkSearch,narrowNetworkSearch,narrowSticky,currentActionStates,keyPaths};
}

async function verifyGalleryMediaStates(win) {
  const states = await inspectProductionMediaStates(win);
  assertProductionMediaStates(states);
  return states;
}
module.exports = { verifyProductionPath, verifyGalleryMediaStates, assertProductionGeometry, assertNetworkSearchGeometry, assertProductionMenu };
