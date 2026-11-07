# 汇流 / Current 设计与验收记录

## 本轮交付

用户选择的汇流方向已经成为可运行的 macOS 桌面候选，而非静态概念图。基于保留旧工作状态的本地基线 01003cb，使用独立源码目录、Electron 配置、应用数据和下载输出。没有覆盖安装、推送、发布或部署。

- 新白色流线 d 标志、冷白/墨色/钴蓝配色；浅色和深色共用语义色。提供界面小图、macOS 图标、Windows 图标和 Dock 资源。
- 固定左导航、文件/状态/大小对齐的中间任务列表、右侧任务详情。真实进度与下一步操作优先，次要信息折叠。
- 未完成任务不再显示无用的大块视频预览。暂停后保留进度，隐藏过期速度和剩余时间。
- 队列、合集、历史、网站搜索、设置继续使用现有功能；设置选中项和开关的深色对比度已修正。键盘操作顺序与视觉顺序对齐。
- 图标不依赖新组件库。旧素材保留。网站、扩展、菜单栏状态符号不在本轮更换范围。

## 与选定概念的比较

保留了概念的三栏结构、低噪音表面、钴蓝主操作和流线 d 标识。实际产品需要保留队列管理、失败恢复、编辑副本、网站搜索和设置，因此没有把概念中简化的四条任务静态画面硬编码进产品。窄窗口使用上下分区，不牺牲导航和任务详情。完成后的播放器与导出功能仍然可用。

## 实际参考与取舍

- [Figcomponents 的 dashboard/table](https://www.figcomponents.com/components/dashboard?id=628dcfcfb379df22b5a65dd2)：对齐行列、搜索筛选、单一主操作。页面标示 CC BY 4.0；本轮仅借鉴信息层级，没有复制代码或素材。
- [Recent 的 Linear mobile 展示](https://recent.design/i/6lc4ss0-linear-mobile)：标题优先、辅助信息退后。实际查看的是展示图片，并非运行原应用。
- [MotionSites Reading Library](https://motionsites.ai/?prompt=reading-library)：内容与背景分层。没有解锁或复制付费源码，也没有把营销页面的巨大标题搬进下载工具。
- [Designspells 的 sheet transition](https://designspells.com/spells/smooth-sheet-transitions-in-sudoku-a-day)：查看公开视频画面，参考轻量过渡。本轮不添加装饰性运动。
- [React Bits Animated List](https://reactbits.dev/components/animated-list)、[Anime.js seek](https://animejs.com/documentation/animation/animation-methods/seek/)、[Uiverse progress](https://uiverse.io/uiverse-astronaut/hungry-dolphin-46)、[TasteSkill](https://www.tasteskill.dev/docs)也已检查。React Bits 不是纯 MIT；其他站点按具体材料授权，不能把整个网站当作免费素材库。本轮没有引入任何站点的代码。

## 验证证据

- TypeScript 双项目检查与生产构建通过。
- 全量前端/桌面测试：89 个测试文件，726 项通过，4 项原有可选集成测试跳过。
- 工作台专项 17 项通过；原有布局工具单元测试 12 项通过。
- 新增 `npm --prefix desktop run test:current-layout`，使用真实生产入口和隔离数据：7 条任务，1120×760 / 760×560 / 760×400，4 个辅助页面、失败状态、浅/深设置均通过，无横向溢出或严重控制台错误。设置选中标签文字对比度分别 4.58:1 / 4.81:1。
- 13 张原生 fixture 截图覆盖浅色、深色、窄窗口、新建、失败、队列、合集、历史、搜索和设置。截图中的47%及失败为明确的测试数据，不是实际下载记录。
- 真实操作：从 UI 解析本机 HTTP 地址 → 下载15.1MB自制视频 → 暂停31% → 继续完成 → 播放本地25秒视频 → 导出 JPEG 画面。源文件与下载文件所有解码视频帧校验一致；容器字节变化源于现有元数据处理。
- 连续录屏160秒，无拼接或倍速，无麦克风音频。交付 MP4 使用 H.264 Constrained Baseline / yuv420p / faststart，1440×1020、30fps，完整解码无错误。录屏完成后仅补充了深色设置对比度与 DOM/键盘顺序修正，主流程视觉与行为不变。

## 尚未覆盖

- 旧 `test:electron-layout` 入口仍等待早于当前工作台的 `.window-main > .download-list > .media-task-banner`，已在改动前的本地基线失配。本轮保留该旧脚本，新增当前工作台的专用原生布局合同。旧脚本入口仍会超时，不能宣称所有验收入口都通过。
- 这段视频证明本机真实下载链路，不证明抖音或其他外站兼容性；抖音实际失败根因仍未核实。
- 未重新执行 Python 全套测试，没有修改 Python 下载逻辑；Windows未运行，仅生成图标格式资源。
- 未打包、公证或安装。新标志尚未做商标检索。

下一步请先评估实际三栏工作台、品牌标志和辅助页面的一致性；认可后再继续合集批量操作、编辑器布局和旧验收脚本迁移，避免在视觉方向未确认前扩大发布范围。
