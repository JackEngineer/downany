# Chrome 扩展：媒体识别 + 一键入队

扩展版本独立于桌面端：当前源码为 `0.9.2`，本轮随 `v0.3.1` 候选包验证，尚未更新商店或公开发布。桥协议和默认端口不变，不新增扩展权限。结果见 [候选记录](../docs/acceptance/v0.3.1-acceptance.md)。

识别当前页面中的多媒体（DOM + 网络嗅探），勾选后发送到本机 **百纳**（Electron）。优先走本机 HTTP 桥 `127.0.0.1:17888`（发送公开 Referer，不读取浏览器 Cookie）；若客户端未运行，会通过 `downany://open` 自动拉起，等桥就绪后再入队。仅在唤醒失败时才退回无 Cookie 的 `downany://add` 协议投递。

纯嗅探逻辑在 `sniff-core.js`（无 Chrome API），桌面端 `desktop/electron/mediaSniff.ts` 与之对齐，便于复用清单解析与 URL 分类。

## 必做：改完代码后重新加载

1. 确认 **Electron 下载器正在运行**（桥才会监听）
2. 打开 `chrome://extensions` →「百纳」→ 点 **重新加载**（版本应为 0.9.2）
3. Chrome 142 及以上首次检测桌面端时，如出现本地网络访问提示，请选择**允许**；否则扩展无法连接 `127.0.0.1:17888`
4. 打开视频页并**播放** → 悬停视频点「下载」，或点工具栏图标 → 勾选媒体 →「下载选中」

网站访问用于网络嗅探；当前显式发送流程不读取或导出浏览器 Cookie。

## 最快用法

```bash
# 终端 1：下载器
cd desktop && DOWNANY_PYTHON="$(pwd)/../venv/bin/python" npm run dev

# 终端 2（可选）：重启 Chrome 并加载扩展
./scripts/setup_chrome_extension.sh
```

然后在扩展页再点一次 **重新加载**。

## 用法

| 操作 | 效果 |
|------|------|
| 悬停页面视频 → 点右上角「下载」 | 页内一键入队（只负责发送；进度看图标角标 / 弹窗） |
| 点击工具栏图标 | 弹出媒体列表 → 勾选 →「下载选中」；底部「最近发送」看进度与百分比 |
| 工具栏角标数字 | 有任务下载时 = **正在下载数量**；否则 = 当前页识别到的媒体数 |
| 「下载本页视频（推荐）」/「仅发送页面链接」 | 把当前页 URL 交给 yt-dlp；抖音精选 `modal_id` 会自动改写成 `/video/{id}` |
| 弹窗底部「最近发送」 | 查看近期任务进度；失败可一键重试（保留原任务输出选项） |
| 右键页面 / 链接 / 选中 URL / 音视频 | 直接发送（不弹窗） |
| 弹窗底部「页内下载按钮」 | 开关页内悬浮按钮（默认开启） |

成功时弹窗会显示「已发送」，底部「最近发送」会持续显示进度；下载器应跳到队列并 toast。弹窗顶部会显示百纳连接状态。**若下载器已退出，扩展会自动尝试打开百纳**（约数秒），就绪后仍走桥入队。若本机未安装 / 未运行过桌面端，会打开扩展内 **安装引导页**，并提供官网下载入口 `https://downany.app/download`。开发联调请先 `npm run desktop`（或 `cd desktop && npm run dev`）至少成功启动一次，系统才会注册 `downany://`。

角标数字：有下载任务时显示**正在下载数量**；否则显示当前标签页已识别到的媒体数量。

## 抖音说明

- 精选/发现页（`jingxuan?modal_id=` 等）会归一成 `douyin.com/video/{id}` 再交给 yt-dlp
- 切换下一条视频（SPA 改 `modal_id`）会自动清空上一条的嗅探结果，并刷新标题
- 网页解析匿名失败（包括 Fresh cookies 提示）不代表用户未登录。可在百纳打开「网页识别」（浏览器抓取），或先播放原页视频，实际检测到媒体后下载；未捕获媒体也不能推断登录状态。仍失败可导出诊断。
- 「页面解析」条目显示当前视频标题，不再用 CDN 预览片体积误导；点「下载本页视频（推荐）」即可

## 识别原理

- **DOM 扫描**：`<video>` / `<audio>` / `<source>` / `og:video` 等
- **网络嗅探**：拦截页面请求中的 `.m3u8` / `.mpd` / `.mp4` / `.webm` / 音视频 Content-Type
- **有效性验证**：清单（m3u8/mpd）必须真实拉取并解析成功才入列（同时读出时长/清晰度）；无大小信息的文件会发 Range 请求验证确实是媒体；过期、404、非媒体内容直接丢弃
- **多码率归并**：同一视频的多个清晰度清单合并为一条（master 优先）
- **过滤**：丢弃 `.ts` / `.m4s` 等分片与小于 100KB 的装饰性音视频（头像/emoji/广告碎片）
- **发送前复核**：媒体地址多带时效签名，发送前再验证一次，已过期的自动跳过并提示，不会把无效任务塞进下载器
- **请求头**：当前显式发送只使用公开 `Referer`（页面 URL），不读取浏览器 Cookie。

许多站点必须先**播放视频**，真实流地址才会出现在网络请求里。

已识别的媒体会写入会话存储，即使扩展后台脚本被浏览器休眠回收，打开弹窗时仍能找回。

## 手动安装（持久）

### Google Chrome

1. `chrome://extensions` → 开发者模式
2. 加载已解压 → 选本目录 `browser-extension/`
3. 固定工具栏图标

### Microsoft Edge（Chromium / MV3）

1. 打开 `edge://extensions`
2. 开启 **开发人员模式**
3. **加载解压缩的扩展** → 选择本目录 `browser-extension/`
4. 固定扩展图标；用法与 Chrome 相同（HTTP 桥 + `downany://` 回退）

### Mozilla Firefox（MV3 临时加载）

Firefox 对 Manifest V3 的支持因版本而异；开发调试可用临时加载：

1. 打开 `about:debugging#/runtime/this-firefox`
2. **临时载入附加组件…** → 选择本目录下的 `manifest.json`
3. 重启浏览器后需重新加载（临时附加组件不持久）
4. 若网络嗅探或 `contextMenus` 权限异常，请优先使用 Chrome/Edge；Firefox 正式上架待后续适配

## 说明

- 需要下载器运行（或至少协议已注册）
- 非 http(s) 页（如 `chrome://`）无法发送
- Cookie 仅经 `127.0.0.1` 本机桥传递，不上传到外部服务器

## 0.9.3 本地候选

显示实际插件 / 桌面 / 下载服务版本，持久保存安全回执，提供进度、原任务重试和成品定位。原生 Chrome 尚需用户重载并检查本地网络权限；构建 ZIP 不代表已加载版本改变。验证范围见 [Mac 连接恢复记录](../docs/acceptance/v0.3.3-macos-connection-recovery.md)。

### Current / 汇流 品牌资源

弹窗和安装引导共用桌面端 `design-system/tokens.css` 与 `assets/brand/current-mark.webp`，随系统外观切换。Chrome 工具栏和通知的 PNG 来自桌面端 `assets/brand/current-app-icon.png`。品牌资产更新后，使用已安装 **ImageMagick 7** 的环境执行 `bash scripts/sync_extension_brand.sh`，再运行 `node --test browser-extension/brand.test.js scripts/build_chrome_extension_zip.test.mjs`。
