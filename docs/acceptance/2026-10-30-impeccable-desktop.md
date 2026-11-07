# Downany 桌面 Impeccable 优化候选 · 2026-10-30

## 身份与边界

- 仓库：`/workspace/downany`，Electron + React Renderer；桌面版本 `0.3.17`。
- 初始分支 `work`，初始工作区干净；实际基线 `20fa5b916369bf58f9d048a47c45a7c44406548d`。
- 候选分支：`feat/m4-impeccable-desktop`。最终提交以此分支 HEAD 和证据目录 `manifest.json` 为准。
- 此基线不代表离线 Mac 的最新源码；历史未推送修改不在本候选内。Mac 连接后须比对、整合，再做原生验收。
- 未 push、合并、发布、部署、替换安装应用，未接触个人数据库、下载文件、Cookie、凭据或认证数据。

## Impeccable 依据

从官方仓库读取技能：<https://github.com/pbakaus/impeccable/tree/skill-v4.8.0/.agents/skills/impeccable>。
版本 `4.8.0`，对应提交 `414603bf14c7a344edb466bb1f85690c77ce8b7d`，临时检出位于 `/tmp/downany-impeccable-4.8`，不安装 hooks。

已读 `SKILL.md` 及 `polish.md`、`harden.md`、`operate.md`、`craft-floor.md`。采用 Operate 模式：保留原有信息架构、下载业务和暖色身份，重点改善阅读、状态、键盘和桌面窄窗口布局。没有购买素材、调用付费 API、引入动画依赖或复制参考站组件。

上下文加载器尝试运行但没有完成：引擎 `0.1.18` 未安装，默认缓存 `/home/agent/.impeccable/bin/0.1.18` 不可写。按技能的 Launcher unavailable 分支直接读取项目上下文、现有 token/CSS/组件，再执行人工审查。未冒充运行过引擎自动检测，也未更改权限。

## 审查结果与实现

1. 浅色辅助文字、成功/失败状态和白字主按钮对比偏低。沿用原暖色系，调深浅色强调色与状态文字，提升深色辅助文字亮度。
2. 队列、合集、历史、搜索、新建下载存在 10–11px 文字。统一主要内容约 13–14px、辅助约 12px；状态与操作保持可扫描。
3. 设置窗口此前采用独立蓝色/冷灰，统一为桌面任务窗口的暖色选择态，并强化组标题、标签和辅助说明的层级。
4. 长标题/路径、窄窗口控件容易拥挤。增加必要的换行、最小宽度保护、工具栏折行及 640/700px 结构断点；主窗口实际最小宽度仍是 760px，未改宿主窗口合同。
5. 新建下载输入关联提示和具体错误，只有无效链接标记 `aria-invalid`；去除重复的品牌眉题，保留产品文案与功能。
6. 确认弹窗忙碌时两个按钮均禁用，可能失去焦点。忙碌时将焦点保留于弹窗，处理无可用按钮的 Tab，保留 Escape/取消与恢复原焦点，并为处理中状态提供中英文文案及回归测试。
7. 浏览器抓取窗口补充地址输入名称、状态播报、焦点环和窄窗口折行；不更改 webview、捕获逻辑或权限。

代表性色对按 WCAG 相对亮度公式计算（不是整页无障碍认证）：

| 内容 / 背景 | 对比度 |
| --- | ---: |
| 浅色辅助文字 `#696e65` / 侧栏 `#f7f6f3` | 4.83:1 |
| 浅色次级文字 `#62665f` / 白色 | 5.86:1 |
| 白字 / 主按钮 `#be4931` | 5.02:1 |
| 成功文字 `#23774c` / `#e9f5ed` | 4.92:1 |
| 失败文字 `#ac433a` / `#fbefed` | 5.16:1 |
| 深色辅助文字 `#a4ad9f` / 悬停面 `#383e37` | 4.74:1 |
| 深色按钮文字 `#242522` / `#f08c6e` | 6.37:1 |

## 实际页面与状态覆盖

所有截图来自 Chromium 中实际生产 Renderer + 明确的模拟 API，不是真实 Mac/Electron/Sidecar 截图。

| 实际入口 | 调整/渲染检查 | 代表截图（证据目录内） |
| --- | --- | --- |
| 任务、任务筛选/本地搜索 | 导航、侧栏字号、状态、长标题、空库、760px 窗口 | `before-tasks.png` / `after-tasks.png` / `after-narrow-tasks.png` |
| 任务详情与输出文件 | 标题层级、来源、预览失败说明、文件名、信息换行、播放控件 | `after-completed.png` |
| 媒体编辑副本 | 返回、时间范围与操作文字、下方控件可滚动访问 | `after-editor.png` / `after-editor-controls.png` |
| 队列 | 表格文字、状态、操作、筛选工具栏、暗色和600px压力检查 | `before-队列.png` / `after-队列.png` / `after-dark-queue.png` |
| 合集 | 标题/进度/操作层级，展开列表 | `before-合集.png` / `after-合集.png` / `after-collection-expanded.png` |
| 历史 | 标题/路径换行、记录操作、清空确认取消及焦点恢复 | `before-历史.png` / `after-历史.png` / `after-history-confirm.png` |
| 应用内搜索 | 平台/关键词/结果层级，加载、取消、结果、失败、无结果 | `after-search-loading.png` / `after-search-results.png` / `after-search-failure.png` / `after-search-no-results.png` |
| 网页搜索 | 外部打开请求反馈、返回导入入口、重复点击保护（模拟） | `after-web-search.png` / `after-web-search-opened.png` |
| 添加下载 | 链接校验、加载/取消、草稿、部分失败、成功、防重复提交、焦点与减少动态效果 | `before-add.png` / `after-add.png` / `after-add-validation.png` / `after-add-success.png` |
| 设置：下载 | 分组/标签/控件，自动保存成功与失败保留草稿 | `before-settings-download.png` / `after-settings-download.png` / `after-settings-save-error.png` |
| 设置：格式与字幕 | 共同字号/颜色/间距/控件与窄窗口 | `before-settings-1.png` / `after-settings-1.png` |
| 设置：外观与行为 | 同上 | `before-settings-2.png` / `after-settings-2.png` |
| 设置：账号与网络 | 同上；无读取任何真实账号数据 | `before-settings-3.png` / `after-settings-3.png` |
| 设置：Telegram | 绑定前表单、长说明和密码输入布局；使用空模拟配置 | `before-settings-4.png` / `after-settings-4.png` |
| 设置：高级 | 共同控件/长文本布局 | `before-settings-5.png` / `after-settings-5.png` |
| 设置：关于与维护 / 网站支持面板 | 共同说明/操作/长文本布局 | `before-settings-6.png` / `after-settings-6.png` |
| 设置加载/深色/保存条 | 加载可见、保存失败的重试/恢复入口、窄窗口换行 | `after-settings-loading.png` / `after-dark-settings.png` |
| 连接失败恢复 | 门禁说明、重新连接、日志入口及换行 | `after-connection-failed.png` |
| 独立浏览器抓取 | 地址输入、媒体候选列表、选择态、状态和焦点样式 | `before-extract.png` / `after-extract.png` |
| 共用确认/提示/弹出操作 | 焦点、忙碌与本地化，提示换行/关闭目标；既有菜单功能回归 | 确认弹窗截图、组件测试 |

`AddConfirmDialog` 等旧组件未在当前生产入口挂载；开发用 design-system gallery 不等于另一个产品页面。共享基础样式保留这些组件的原有结构与功能。

## 验证结果与证据边界

- `npm --prefix desktop test`：89 个文件通过，722 项通过，4 项原有跳过；跳过不计通过。
- 最后一次输入错误语义微调后，补跑 NewDownloadDialog / ConfirmDialog 定向回归：2 个文件、12 项通过，详见 `final-targeted.log`。
- `npm --prefix desktop run build`：通过，含 Electron Main / Renderer TypeScript 检查和 Vite 生产构建。Electron 布局命令生成 development 构建后，已重新生产构建。
- `npm --prefix desktop run test:electron-layout:unit`：12 项通过。
- `git diff --check`：通过。
- 项目未定义 lint 命令，没有声称独立 lint 已通过。
- 浏览器模拟：`after-results.json` 记录逐项尺寸/横向溢出断言、页面脚本错误与交互检查；实际窗口宽 1100/760/1400px，600px 是缩放布局压力模拟，不是原生窗口尺寸或真实 200% 缩放验收。
- 浏览器截图中的媒体来自本地合成的两秒测试视频；API 全部为隔离 fixture，不产生真实下载/导出/Telegram 发送。网页搜索只验证模拟外部打开请求，未访问真实平台。
- **Electron 原生布局命令未通过**：`npm --prefix desktop run test:electron-layout` 在启动 Electron 时被 SUID sandbox 配置阻止，进程 `SIGTRAP`。原始错误要求 chrome-sandbox 为 root 所有且 mode 4755。本任务禁止修改安全权限，未 chmod/chown、未禁用 Electron 沙箱或重试绕过。
- 真实 macOS 窗口、系统字体渲染、traffic lights/拖动、原生文件选择、IPC/Sidecar、嵌入网页登录/捕获、真实下载/导出、Telegram 已绑定状态、屏幕阅读器和 Windows 原生高对比均未实机验收；保持为后续事项，不推断通过。

## 复现浏览器检查

`desktop/scripts/impeccable-ui-qa.cjs` 仅用于浏览器 fixture 检查，不进入应用运行路径，也不增加项目依赖。可将 Playwright 独立安装到临时目录；需要已有 Chromium、Node 和可选生成测试视频的 FFmpeg。

```bash
npm --prefix desktop run build
npm install --prefix /tmp/downany-qa playwright --ignore-scripts --cache /tmp/downany-npm-cache
ffmpeg -v error -f lavfi -i color=c=0x29352e:s=640x360:d=2 -c:v libx264 -pix_fmt yuv420p -movflags +faststart -y /tmp/downany-qa/qa-media.mp4
# 独立终端启动静态服务
python3 -m http.server 4173 --bind 127.0.0.1 --directory desktop/dist
# 另一个终端运行
DOWNANY_QA_PLAYWRIGHT=/tmp/downany-qa/node_modules/playwright node desktop/scripts/impeccable-ui-qa.cjs after
```

可用 `DOWNANY_QA_CHROMIUM`、`DOWNANY_QA_MEDIA`、`DOWNANY_QA_EVIDENCE` 指定浏览器、测试视频、证据位置。当前证据目录为 `/workspace/downany-impeccable-evidence`；对比图、日志、结果 JSON、最终补丁和 manifest 一同交付，未提交生成资源到仓库。
