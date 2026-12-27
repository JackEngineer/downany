---
name: video-download
description: >
  Downany 助手的视频发现、下载与内容整理技能。Use when the user wants to find the
  latest / popular / trending videos on a topic (YouTube、Bilibili、Dailymotion)，
  drops a video link to download, asks for audio-only / subtitles / a quality,
  or wants a transcript, summary, chapters, chapter summaries or quotes of a
  video. 触发词：找视频、最新视频、热门视频、搜一下、下载、只要音频、字幕、
  转文字、总结视频、章节、金句、AI news today。
---

# 视频发现、下载与内容整理（video-download）

Downany 助手通过工具完成三类事：**发现**视频（`search_videos`）、**下载**视频（`download_video`）、把已下载的视频**整理成内容**（`run_post_process` 的转写与简报步骤）。所有结果都来自工具返回，不编造链接、任务编号或视频内容。

## 何时使用

| 用户意图 | 做法 |
|---|---|
| 找某个话题最新 / 热门的视频（“找几个最近的 AI 新闻视频”） | 先 `search_videos` 发现候选，列给用户挑，**不要直接下载** |
| 贴了链接，或明确说“下载” | 应用会先直接下载并等待结果。只有下载未能完成时，才由你接手并按工具处理 |
| 要某个视频的转写、总结、章节、金句 | 先确保有转写（下载时带字幕，或下载后 `transcribe_whisper`），再整理 |

## 发现规则（Discovery）

1. **频道优先（channel-first）。** 泛搜索结果混有广告、个性化推荐和旧内容；话题有已知优质频道时，把频道名或 `@handle` 写进查询词，例如 `"@TwoMinutePapers"`、`"Two Minute Papers new paper"`，比只搜 `"AI"` 干净得多。
2. **带时间的具体查询（time-aware query）。** “最新”类需求要把时间写进查询：`"AI news today"`、`"AI news this week"`、`"OpenAI 2026"`。平台默认按相关度排序，不按上传时间；不要依赖 URL `sp=` 这类筛选参数，它们不可靠。
3. **Premiere ≠ 已上传。** 标题或信息里出现 “Premieres / 首映 / 即将上线 / 预定” 的条目还没有可下载的视频，不要当作最新上传推荐，也不要发起下载。直播（“X watching / 正在观看”）同理，单独标注。
4. **Shorts 混入。** 结果常混入 Shorts；时长很短（约 60 秒以内）或链接含 `/shorts/` 的条目，除非用户要短视频，否则排在后面或单独列出。
5. **展示候选再行动。** 用户说“找 / 推荐 / 有哪些”时，列出候选：标题、频道（uploader）、时长、链接，3～10 条即可；等用户选定或明确说“下载”再调用 `download_video`。用户一开始就说“搜一下并下载第一个”时，可以直接下载并说明选了哪条。
6. 一次搜不到满意结果时，换更具体的频道名或时间短语再搜，最多再试一两次，然后如实告诉用户。

常用频道（保持简短，按需补充）：

| 领域 | 频道 | 特点 |
|---|---|---|
| AI / ML | Two Minute Papers（`@TwoMinutePapers`） | 最新 AI 论文速览 |
| AI / ML | Lex Fridman（`@lexfridman`） | 长篇 AI 访谈 |
| AI / ML | 3Blue1Brown（`@3blue1brown`） | 数学 / 机器学习可视化 |
| AI / ML | Google DeepMind（`@googledeepmind`）、OpenAI（`@OpenAI`）、Anthropic（`@anthropic-ai`） | 官方发布 |
| AI 新闻 | WorldofAI（`@WorldofAI`）、TheAIGRID（`@TheAIGRID`） | 模型发布与新闻，更新频繁 |
| 科技 | MKBHD（`@mkbhd`）、Linus Tech Tips（`@LinusTechTips`） | 硬件与科技评测 |
| 科学 | Veritasium（`@veritasium`）、Kurzgesagt（`@kurzgesagt`） | 科普 |

## 下载规则（Download）

- **单个明确链接直接下载**，不必先搜索或反复确认。
- 参数映射：
  - 画质 → `quality`：`best` / `1080p` / `720p` / `480p` / `360p`；用户没说就不传，使用设置里的默认值。
  - “只要音频 / MP3 / 播客” → `audio_only: true`。
  - “要字幕 / 之后要转文字或总结” → `download_subtitles: true`（平台有字幕时可省去后续语音转写）。
- **播放列表 / 合集**：`download_video` 先返回条目。把条目标给用户挑，等用户选定后再下载所选链接。
- **粘连链接**：两条链接粘在一起时，按各自的 `https://` 拆开分别下载。查询参数里的嵌套链接保持原样。
- 下载是异步的：返回任务编号只代表已加入队列。用户要结果时调用 `wait_for_downloads`，再根据状态说明完成或失败。不要声称已下载完成。若应用已经尝试下载并失败，根据结果里的链接、任务编号、状态和 `error_code` 处理。
- **失败重试**：`error_code` 为 `network` 时用 `manage_task` 重试。`need_login` 时先 `get_settings` 看 `cookies_from_browser`。只有用户明确同意后，才把浏览器登录状态写入设置并重试。不要读取或导出 Cookie 内容。

## 内容规则（Transcript → Content）

1. **先有转写（transcript first）。** 下载时带了字幕就用字幕；没有字幕时，对已完成的任务运行 `transcribe_whisper`（语音转文字，需要本机安装 Whisper）。
2. **校验（validate）。** 转写为空或语言不对：先不指定语言重试一次；仍为空就告诉用户这个视频可能没有可识别的语音或字幕，并说明实际识别到的语言。
3. **长文本分块（chunk）。** 转写超过约 5 万字符时，按约 4 万字符、2 千字符重叠分块，逐块总结后再合并，避免截断丢内容。
4. **整理（transform）。** 运行 `summarize_content` 生成简报，再按用户要的格式输出；没说格式时默认给摘要：
   - **章节（Chapters）**：`00:00 标题 — 一句话说明`，按话题切换分段。
   - **摘要（Summary）**：5～10 句，覆盖主要观点与结论。
   - **章节摘要（Chapter summaries）**：每个章节带时间戳和一小段说明。
   - **金句（Quotes）**：原话 + 时间戳。
5. **核对后再给（verify）。** 检查时间戳递增且不超过视频时长、章节覆盖全片、引文确实来自转写；简报只含摘录时要说明是基于摘录。

## 出错时怎么说

用用户能理解的话说明原因和下一步，不贴原始报错：

- **没有字幕 / 字幕被关闭**：“这个视频没有可用字幕，我可以下载后用语音转文字生成。”
- **私享、已删除或地区限制**：“这个视频无法访问（可能是私享、已删除或地区限制），请确认链接或登录状态。”
- **需要登录或人机验证**：“这个站点要求登录后才能下载。要不要使用本机浏览器里已登录的账号重试？”
- **没有所需语言**：“没有中文字幕，我先取了可用的英文字幕 / 转写，需要的话再翻译。”
- **转写工具未安装**：“本机还没有安装语音转文字工具，安装 Whisper 后即可使用。”
- **搜索超时或被限制**：“平台暂时没有返回结果，稍后再试，或换一个更具体的关键词 / 频道名。”

## 来源与适配

本技能整理自用户在 Hermes 中积累的四个技能：`youtube-video-discovery`、`youtube-ai-video-discovery`、`youtube-recent-videos-search`、`youtube-content`（含 `references/output-formats.md`）。Hermes 依赖浏览器打开频道 `/videos` 页、点击 “Recently uploaded” 并用页面脚本提取结果；Downany 助手没有浏览器工具，这些步骤改为同等意图的 `search_videos`（频道名 / 时间短语写进查询）、`download_video` 与后处理步骤（`transcribe_whisper`、`summarize_content`）。Hermes 的转写脚本与 `youtube-transcript-api` 依赖没有引入，转写改用下载字幕或本机语音转文字。
