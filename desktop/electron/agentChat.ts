/** 应用内下载助手：配置存储与仅限本机的流式对话端点。 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { createOpenAI } from "@ai-sdk/openai";
import {
  convertToModelMessages,
  createUIMessageStream,
  pipeUIMessageStreamToResponse,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type UIMessage,
  type UIMessageStreamWriter,
} from "ai";
import { z } from "zod";

import type { AgentChatConfig, AgentChatConfigInput, AgentChatEndpoint } from "./agentChatTypes";

export type { AgentChatConfig, AgentChatConfigInput, AgentChatEndpoint } from "./agentChatTypes";

export const AGENT_CHAT_HOST = "127.0.0.1";
export const AGENT_CHAT_PATH = "/api/chat";
export const AGENT_CHAT_MAX_STEPS = 12;
const CONFIG_FILE = "agent-chat.json";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_LISTED_TASKS = 30;
export const MAX_CHAT_URLS = 20;
const URL_PATTERN = /https?:\/\/[^\s<>"'`，。！？；：、（）【】《》「」]+/gi;
const EMBEDDED_URL_START = /https?:\/\//gi;
const ACTIVE_TASK_STATUSES = new Set(["pending", "downloading", "paused"]);
const COOKIE_BROWSERS = ["chrome", "safari", "firefox", "edge"] as const;
const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}'"]+$/;
const FILLER_PATTERN = /[\s\p{P}\p{S}]+/gu;
const NEED_MODEL_TEXT = "直接粘贴视频链接即可开始下载。查看任务、后处理等其他操作需要先在“模型配置”中填写服务地址和模型名称。";
export const SEARCH_TIMEOUT_MS = 30_000;
export const PARSE_TIMEOUT_MS = 30_000;
const SEARCH_RESULT_EVENT = "search.result";
const PARSE_RESULT_EVENT = "download.parseResult";
const OPTION_LINE = /^下载选项：(.+)$/;
const READ_TEXT_LIMIT = 8_000;
const READ_TEXT_MAX = 20_000;
export const DIRECT_DOWNLOAD_TIMEOUT_SEC = 600;
const DOWNLOAD_WAIT_POLL_MS = 500;
const DOWNLOAD_FILLERS = [
  "请", "帮我", "帮忙", "下载", "下一下", "把", "这个", "一下", "视频", "要", "我", "给",
  "please", "download", "this", "the", "video", "link",
] as const;
const AUDIO_ONLY_PHRASES = ["只要音频", "仅音频", "audio only", "播客", "mp3"] as const;
const SUBTITLE_PHRASES = ["字幕", "subtitles"] as const;
const QUALITY_PHRASES = ["最高画质", "画质", "原画", "best", "1080p", "720p", "480p", "360p"] as const;
const NEGATION_BEFORE = /(?:不要|不用|无需|不需要|别|without|no)\s*$/i;
const DOWNLOAD_OPTION_PHRASES = [...AUDIO_ONLY_PHRASES, ...SUBTITLE_PHRASES, ...QUALITY_PHRASES];
const QUALITY_TOKEN = /\b(best|1080p|720p|480p|360p)\b/i;

export type SidecarRequest = (method: string, payload: Record<string, unknown>) => Promise<unknown>;
export type SidecarEvent = { event: string; payload: Record<string, unknown> };
export type SubscribeSidecarEvents = (handler: (event: SidecarEvent) => void) => () => void;
export type WaitForSearchResult = (searchId: string, timeoutMs: number, signal?: AbortSignal) => Promise<unknown>;
export type WaitForParseResult = (parseId: string, timeoutMs: number, signal?: AbortSignal) => Promise<unknown>;
export type OpenOutputPath = (target: string, reveal: boolean) => Promise<void>;
export type AgentToolsOptions = {
  waitForSearchResult?: WaitForSearchResult;
  waitForParseResult?: WaitForParseResult;
  searchTimeoutMs?: number;
  parseTimeoutMs?: number;
  openPath?: OpenOutputPath;
};

/** Electron `safeStorage` 的最小子集，便于在无界面测试中替换。 */
export interface SecretCodec {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

type StoredConfig = {
  baseUrl: string;
  model: string;
  apiKeyEnc?: string;
  apiKeyEncoding?: "safeStorage" | "base64";
};

export const AGENT_SYSTEM_PROMPT = [
  "你是 Downany · 百纳 的下载助手，应用的所有日常操作都通过你完成。",
  "能力：按关键词搜索视频、按链接新建下载（可选画质、仅音频、字幕）、查看并控制下载任务（暂停、继续、取消、重试、删除、全部暂停/继续、清理已完成）、查看下载历史、查看和修改下载与后处理设置、运行/查询/取消下载后处理（读取媒体信息、提取音频、剪辑、抽帧、语音转文字、生成简报、整理文件等），以及在文件夹中打开已下载文件或产物目录。",
  "只通过提供的工具操作，不要编造链接、任务编号或结果；需要任务编号时先查询任务列表。回答简洁，默认使用用户的语言。",
  "找视频：泛搜索混有广告和旧内容，优先把频道名或 @handle 写进查询，“最新”类需求加时间短语（如 AI news this week）；标注“首映 / Premieres”的还没上传、直播与 Shorts 单独说明。",
  "先列候选（标题、频道、时长、链接）让用户挑；只有用户明确要求下载或选定后才调用 download_video。",
  "播放列表或合集链接会先返回条目。把条目标给用户挑，等用户选定后再下载所选链接。",
  "用户只要求下载链接时，应用会先直接下载并等待结果，成功则不会把消息交给你。只有下载未能完成时才会把结果说明交给你。下载是异步的。用户要结果时调用 wait_for_downloads，再根据任务状态说明完成或失败原因。失败且 error_code 为 network 时可重试；need_login 时先查看 cookies_from_browser，用户同意后再改设置并重试。不要在用户未同意时读取浏览器登录状态。不要自行开启 Cookie。",
  "要转写、总结、章节或金句：先下载时带字幕，或下载完成后运行语音转文字，再用 read_post_process_text 读取转写或简报；转写很长时分段读取后合并，时间戳与引文须来自转写。",
  "You are the Downany download assistant and primary interface. Use the provided tools to search, download, wait for completion, control tasks, inspect history, view or update settings, run post-processing, and open outputs. Prefer channel-first, time-aware searches; show candidates and download only when asked. Playlist links return entries first. The app downloads link-only requests first and calls you only when a download cannot finish. Retry network failures. Use browser cookies only after the user agrees. Never enable cookies yourself. Never invent links or task IDs; reply concisely in the user's language.",
].join("\n");

export function skillBody(markdown: string): string {
  return markdown.replace(/^---[\s\S]*?---\s*/, "").trim();
}

export function buildSystemPrompt(skillText = ""): string {
  const skill = skillBody(skillText);
  return skill ? `${AGENT_SYSTEM_PROMPT}\n\n${skill}` : AGENT_SYSTEM_PROMPT;
}

const qualitySchema = z.enum(["best", "1080p", "720p", "480p", "360p"]);

type SnapshotTask = {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  platform?: unknown;
  file_path?: unknown;
  created_at?: unknown;
  error_code?: unknown;
};

export type TaskSummary = {
  id: string;
  title: string;
  status: string;
  platform: string;
  file_path: string;
  error_code: string;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function collectTaskSummaries(snapshot: unknown, limit?: number): TaskSummary[] {
  const tasks = (snapshot as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return [];
  const listed = (tasks as SnapshotTask[])
    .filter((task) => typeof task?.id === "string")
    .map((task, index) => ({ task, index, created: Date.parse(text(task.created_at)) || 0 }))
    .sort((a, b) => b.created - a.created || b.index - a.index);
  return (limit === undefined ? listed : listed.slice(0, limit)).map(({ task }) => ({
    id: text(task.id),
    title: text(task.title),
    status: text(task.status),
    platform: text(task.platform),
    file_path: text(task.file_path),
    error_code: text(task.error_code),
  }));
}

export function summarizeTasks(snapshot: unknown): TaskSummary[] {
  return collectTaskSummaries(snapshot, MAX_LISTED_TASKS);
}

function splitConcatenatedUrls(value: string): string[] {
  const starts = [...value.matchAll(EMBEDDED_URL_START)]
    .map((match) => match.index ?? 0)
    .filter((index) => index === 0 || !/[=&/?#]/.test(value[index - 1] ?? ""));
  if (starts.length <= 1) return [value];
  return starts.map((start, index) => value.slice(start, starts[index + 1] ?? value.length));
}

export function extractUrls(value: string): string[] {
  const urls: string[] = [];
  for (const match of value.matchAll(URL_PATTERN)) {
    for (const piece of splitConcatenatedUrls(match[0])) {
      const url = piece.replace(TRAILING_URL_PUNCTUATION, "");
      if (!/^https?:\/\/[^/?#]+/i.test(url) || urls.includes(url)) continue;
      urls.push(url);
      if (urls.length >= MAX_CHAT_URLS) return urls;
    }
  }
  return urls;
}

async function waitForDownloads(
  sidecarRequest: SidecarRequest,
  taskIds: string[] | undefined,
  timeoutSec: number,
  signal?: AbortSignal,
  pollMs = DOWNLOAD_WAIT_POLL_MS,
): Promise<{ tasks: TaskSummary[]; timedOut: boolean }> {
  const deadline = Date.now() + timeoutSec * 1000;
  const wanted = taskIds?.length ? new Set(taskIds) : null;
  while (true) {
    if (signal?.aborted) throw new Error("等待下载已取消");
    const listed = collectTaskSummaries(await sidecarRequest("app.getSnapshot", {}));
    const watched = wanted ? listed.filter((task) => wanted.has(task.id)) : listed;
    const missing = wanted ? [...wanted].filter((id) => !watched.some((task) => task.id === id)) : [];
    const active = watched.filter((task) => ACTIVE_TASK_STATUSES.has(task.status));
    if ((missing.length === 0 && active.length === 0) || Date.now() >= deadline) {
      return { tasks: watched, timedOut: missing.length > 0 || active.length > 0 };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

function lastUserText(messages: UIMessage[]): string {
  const last = [...messages].reverse().find((message) => message?.role === "user");
  if (!last || !Array.isArray(last.parts)) return "";
  return last.parts.map((part) => (part?.type === "text" ? part.text : "")).join("\n");
}

export type DownloadOptions = {
  quality?: z.infer<typeof qualitySchema>;
  audio_only?: boolean;
  download_subtitles?: boolean;
};

export type ChatRoute =
  | { kind: "direct-download"; request: { urls: string[]; options: DownloadOptions }; extraUnconfiguredNote: boolean }
  | { kind: "model" }
  | { kind: "need-model" };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripPhrases(value: string, phrases: readonly string[]): string {
  let rest = value;
  const ordered = [...phrases].sort((a, b) => b.length - a.length);
  for (const phrase of ordered) {
    if (/^[\x00-\x7F]+$/.test(phrase)) {
      rest = rest.replace(new RegExp(`\\b${escapeRegExp(phrase)}\\b`, "gi"), " ");
    } else {
      rest = rest.split(phrase).join(" ");
    }
  }
  return rest;
}

function parseQuality(value: string): DownloadOptions["quality"] | undefined {
  const token = value.match(QUALITY_TOKEN)?.[1]?.toLowerCase();
  if (token === "best" || token === "1080p" || token === "720p" || token === "480p" || token === "360p") return token;
  if (value.includes("最高画质") || value.includes("原画")) return "best";
  return undefined;
}

function remainderAfterUrls(value: string, urls: string[]): string {
  return urls.reduce((text, url) => text.split(url).join("\n"), value);
}

function phrasePresent(value: string, phrase: string): boolean {
  if (/^[\x00-\x7F]+$/.test(phrase)) return new RegExp(`\\b${escapeRegExp(phrase)}\\b`, "i").test(value);
  return value.includes(phrase);
}

function phraseWanted(value: string, phrase: string): boolean {
  if (!phrasePresent(value, phrase)) return false;
  const haystack = value.toLowerCase();
  const needle = phrase.toLowerCase();
  let from = 0;
  while (from < haystack.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    if (!NEGATION_BEFORE.test(value.slice(Math.max(0, index - 12), index))) return true;
    from = index + needle.length;
  }
  return false;
}

function parseDownloadOptions(value: string): DownloadOptions {
  const options: DownloadOptions = {};
  const urls = extractUrls(value);
  const rest = remainderAfterUrls(value, urls);
  const optionLine = rest.split("\n").map((line) => line.trim()).find((line) => OPTION_LINE.test(line));
  const raw = optionLine?.match(OPTION_LINE)?.[1] ?? rest;
  const quality = parseQuality(raw);
  if (quality) options.quality = quality;
  if (AUDIO_ONLY_PHRASES.some((phrase) => phraseWanted(raw, phrase))) options.audio_only = true;
  if (SUBTITLE_PHRASES.some((phrase) => phraseWanted(raw, phrase))) options.download_subtitles = true;
  return options;
}

function downloadRemainder(value: string): string {
  const urls = extractUrls(value);
  const rest = remainderAfterUrls(value, urls);
  const lines = rest.split("\n").map((line) => line.trim()).filter(Boolean);
  const optionLines = lines.filter((line) => OPTION_LINE.test(line));
  if (optionLines.length > 1) return "下载选项";
  const other = lines.filter((line) => !OPTION_LINE.test(line)).join(" ");
  const withoutOptions = stripPhrases(other, DOWNLOAD_OPTION_PHRASES);
  return stripPhrases(withoutOptions, DOWNLOAD_FILLERS).replace(FILLER_PATTERN, "");
}

export function routeChatTurn(userText: string, modelConfigured: boolean): ChatRoute {
  const urls = extractUrls(userText);
  const options = parseDownloadOptions(userText);
  const leftover = urls.length ? downloadRemainder(userText) : userText;
  if (urls.length > 0 && leftover === "") {
    return { kind: "direct-download", request: { urls, options }, extraUnconfiguredNote: false };
  }
  if (urls.length > 0) {
    if (modelConfigured) return { kind: "model" };
    return { kind: "direct-download", request: { urls, options }, extraUnconfiguredNote: true };
  }
  if (modelConfigured) return { kind: "model" };
  return { kind: "need-model" };
}

function taskFailed(task: TaskSummary): boolean {
  return task.status === "failed" || (task.status === "cancelled" && task.error_code !== "");
}

function downloadFailed(outcome: DirectDownloadOutcome): boolean {
  return !outcome.timedOut && (outcome.enqueueFailed.length > 0 || outcome.tasks.some(taskFailed));
}

function outcomeNote(outcome: DirectDownloadOutcome, urlsByTask: Map<string, string>): string {
  const lines = ["下载结果："];
  for (const failed of outcome.enqueueFailed) {
    lines.push(`url=${failed.url} status=enqueue_failed error=${failed.error}`);
  }
  for (const task of outcome.tasks) {
    lines.push(`url=${urlsByTask.get(task.id) ?? ""} task=${task.id} status=${task.status} error_code=${task.error_code}`);
  }
  lines.push("网络失败可以重试。需要登录时先询问用户，得到同意后再使用浏览器登录。不要自行开启 Cookie。");
  return lines.join("\n");
}

export type DownloadToolOutput = { url: string; taskIds: string[] };
export type PlaylistEntryPreview = { index: number; title: string; url: string; available: boolean };
export type PlaylistPreview = {
  kind: "playlist";
  url: string;
  title: string;
  entries: PlaylistEntryPreview[];
  quality?: DownloadOptions["quality"];
  audio_only?: boolean;
  download_subtitles?: boolean;
};
export type DownloadResult = DownloadToolOutput | PlaylistPreview;

export type DirectDownloadOutcome = {
  enqueueFailed: Array<{ url: string; error: string }>;
  playlists: PlaylistPreview[];
  tasks: TaskSummary[];
  timedOut: boolean;
};

export function looksLikePlaylistUrl(url: string): boolean {
  const text = url.trim().toLowerCase();
  if (!text) return false;
  if (text.includes("list=") || text.includes("/playlist") || text.includes("/lists/") || text.includes("/collection/") || text.includes("/series/")) {
    return true;
  }
  return text.includes("bilibili.com") && (
    text.includes("/video/") || text.includes("/bangumi/play/") || text.includes("season") || text.includes("episode") || text.includes("favlist")
  );
}

function playlistEntries(payload: Record<string, unknown>): PlaylistEntryPreview[] {
  const raw = Array.isArray(payload.entries) ? payload.entries : [];
  return raw.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const entry = item as Record<string, unknown>;
    const url = text(entry.url).trim();
    if (!url) return [];
    const parsed = Number(entry.index);
    return [{
      index: Number.isFinite(parsed) && parsed > 0 ? parsed : index + 1,
      title: text(entry.title).trim() || url,
      url,
      available: entry.available !== false && entry.available !== "0",
    }];
  });
}

function createdTaskIds(response: unknown): string[] {
  const ids = (response as { taskIds?: unknown } | null)?.taskIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "") : [];
}

type DownloadInput = DownloadOptions & { url: string };

async function inspectPlaylist(
  sidecarRequest: SidecarRequest,
  options: AgentToolsOptions,
  url: string,
  signal?: AbortSignal,
): Promise<PlaylistPreview | null> {
  const wait = options.waitForParseResult;
  if (!wait) return null;
  const started = await sidecarRequest("download.parseUrls", { urls: [url], allow_playlist: true, login_mode: "auto" }) as { parseId?: unknown };
  const parseId = text(started?.parseId);
  if (!parseId) throw new Error("无法解析这个链接，请稍后再试");
  let result: unknown;
  try {
    result = await wait(parseId, options.parseTimeoutMs ?? PARSE_TIMEOUT_MS, signal);
  } catch (error) {
    await sidecarRequest("download.cancelParse", { parseId }).catch(() => undefined);
    if (signal?.aborted) throw error;
    throw new Error("解析超时，请稍后再试");
  }
  const payload = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  if (payload.ok === false) throw new Error("无法解析这个链接，请确认链接后重试");
  const entries = playlistEntries(payload);
  if (entries.length <= 1) return null;
  const playlist = payload.playlist && typeof payload.playlist === "object" ? payload.playlist as Record<string, unknown> : {};
  const info = payload.info && typeof payload.info === "object" ? payload.info as Record<string, unknown> : {};
  return {
    kind: "playlist",
    url,
    title: text(playlist.title).trim() || text(info.title).trim() || url,
    entries,
  };
}

async function startDownload(
  sidecarRequest: SidecarRequest,
  { url, quality, audio_only, download_subtitles }: DownloadInput,
  toolOptions: AgentToolsOptions = {},
  signal?: AbortSignal,
): Promise<DownloadResult> {
  if (!/^https?:\/\//i.test(url)) throw new Error("仅支持 http(s) 链接");
  if (looksLikePlaylistUrl(url)) {
    const preview = await inspectPlaylist(sidecarRequest, toolOptions, url, signal);
    if (preview) {
      return {
        ...preview,
        ...(quality ? { quality } : {}),
        ...(audio_only ? { audio_only: true } : {}),
        ...(download_subtitles ? { download_subtitles: true } : {}),
      };
    }
  }
  const taskOptions: Record<string, unknown> = {};
  if (quality) taskOptions.quality = quality;
  if (audio_only) taskOptions.postprocessing = "mp3";
  if (download_subtitles !== undefined) taskOptions.download_subtitles = download_subtitles;
  const created = await sidecarRequest("download.createTasks", {
    urls: [url],
    items: [{ url }],
    expand_playlists: false,
    login_mode: "auto",
    ...(Object.keys(taskOptions).length ? { task_options: taskOptions } : {}),
  });
  return { url, taskIds: createdTaskIds(created) };
}

function runArtifacts(run: Record<string, unknown>): Array<Record<string, unknown>> {
  const source = Array.isArray(run.source_artifacts) ? run.source_artifacts : [];
  const steps = Array.isArray(run.step_results) ? run.step_results : [];
  const produced = steps.flatMap((step) => {
    if (!step || typeof step !== "object") return [];
    const items = (step as { produced?: unknown }).produced;
    return Array.isArray(items) ? items : [];
  });
  return [...source, ...produced].filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function insideDir(filePath: string, dir: string): boolean {
  const root = path.resolve(dir);
  const target = path.resolve(filePath);
  return target === root || target.startsWith(root + path.sep);
}

function writeText(writer: UIMessageStreamWriter, value: string): void {
  const id = `text-${randomBytes(6).toString("hex")}`;
  writer.write({ type: "text-start", id });
  writer.write({ type: "text-delta", id, delta: value });
  writer.write({ type: "text-end", id });
}

function linkSummary(outcome: DirectDownloadOutcome, withNote: boolean): string {
  const lines: string[] = [];
  const completed = outcome.tasks.filter((task) => task.status === "completed").length;
  const failedTasks = outcome.tasks.filter(taskFailed).length;
  const cancelled = outcome.tasks.filter((task) => task.status === "cancelled" && !taskFailed(task)).length;
  if (completed) lines.push(`已下载完成 ${completed} 个链接。`);
  if (outcome.playlists.length) lines.push(`有 ${outcome.playlists.length} 个合集，请在下方选择要下载的条目。`);
  if (outcome.timedOut) lines.push("下载仍在进行，进度会显示在下方。");
  if (outcome.enqueueFailed.length) lines.push(`有 ${outcome.enqueueFailed.length} 个链接未能加入下载，请检查链接后重试。`);
  if (failedTasks) lines.push(`有 ${failedTasks} 个下载没有完成，请检查链接后重试。`);
  if (cancelled) lines.push(`有 ${cancelled} 个下载已取消。`);
  if (!lines.length) lines.push("这次没有开始下载。");
  if (withNote) lines.push("消息里的其他要求需要先在“模型配置”中设置模型才能处理。");
  return lines.join("\n");
}

const searchPlatformSchema = z.enum(["youtube", "bilibili", "dailymotion"]);

type SearchInput = {
  query: string;
  platform?: z.infer<typeof searchPlatformSchema>;
  maxResults?: number;
};

export type SearchToolItem = { title: string; uploader: string; duration: number; url: string; platform: string };

function numeric(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function searchItems(payload: Record<string, unknown>, limit: number): SearchToolItem[] {
  const items = Array.isArray(payload.items) ? payload.items as Array<Record<string, unknown> | null> : [];
  return items
    .map((item) => ({
      title: text(item?.title).trim(),
      uploader: text(item?.uploader).trim(),
      duration: numeric(item?.duration),
      url: text(item?.url).trim(),
      platform: text(item?.platform),
    }))
    .filter((item) => item.title && item.url)
    .slice(0, limit);
}

async function searchVideos(
  sidecarRequest: SidecarRequest,
  options: AgentToolsOptions,
  { query, platform, maxResults }: SearchInput,
  signal?: AbortSignal,
): Promise<SearchToolItem[]> {
  const wait = options.waitForSearchResult;
  if (!wait) throw new Error("搜索暂不可用，请稍后再试");
  const searchId = randomUUID();
  const limit = maxResults ?? 10;
  // 先订阅再发请求：快速结果可能早于 search.query 的响应到达。
  const pending = wait(searchId, options.searchTimeoutMs ?? SEARCH_TIMEOUT_MS, signal);
  try {
    await sidecarRequest("search.query", { query, platform: platform ?? "youtube", maxResults: limit, searchId });
  } catch (error) {
    pending.catch(() => undefined);
    throw error;
  }
  let result: unknown;
  try {
    result = await pending;
  } catch (error) {
    await sidecarRequest("search.cancel", { searchId }).catch(() => undefined);
    if (signal?.aborted) throw error;
    throw new Error("搜索超时，平台暂时没有返回结果，请稍后再试或换个更具体的关键词");
  }
  const payload = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  if (payload.ok === false) throw new Error("搜索失败，请换个关键词或稍后再试");
  return searchItems(payload, limit);
}

export function createAgentTools(sidecarRequest: SidecarRequest, options: AgentToolsOptions = {}) {
  return {
    search_videos: tool({
      description: [
        "按关键词在 YouTube / Bilibili / Dailymotion 搜索视频，返回标题、频道、时长（秒）和链接，供用户挑选；不会下载。",
        "泛搜索混有广告和旧内容：优先把频道名或 @handle 写进 query（如 \"@TwoMinutePapers\"），找最新内容时加时间短语（如 \"AI news this week\"）。",
        "Search videos by keyword. Prefer channel-first, time-aware queries; present results and download only when the user asks.",
      ].join(" "),
      inputSchema: z.object({
        query: z.string().min(1).max(300).describe("搜索词，可含频道名 / @handle 与时间短语"),
        platform: searchPlatformSchema.optional().describe("默认 youtube"),
        maxResults: z.number().int().min(1).max(30).optional().describe("默认 10"),
      }),
      execute: (input, { abortSignal }) => searchVideos(sidecarRequest, options, input, abortSignal),
    }),
    list_processors: tool({
      description: "列出可用的下载后处理步骤及其参数。List available post-processing steps.",
      inputSchema: z.object({}),
      execute: async () => sidecarRequest("harness.listProcessors", {}),
    }),
    list_tasks: tool({
      description: "列出最近的下载任务（最多 30 条，最新在前，含失败码 error_code）。List recent download tasks.",
      inputSchema: z.object({}),
      execute: async () => summarizeTasks(await sidecarRequest("app.getSnapshot", {})),
    }),
    wait_for_downloads: tool({
      description: "等待下载结束。省略 taskIds 时等待当前全部进行中的任务。Wait until downloads finish or time out.",
      inputSchema: z.object({
        taskIds: z.array(z.string().min(1)).max(30).optional().describe("要等待的任务编号；省略则等待当前全部进行中任务"),
        timeoutSec: z.number().int().min(1).max(180).optional().describe("最多等待秒数，默认 60"),
      }),
      execute: async ({ taskIds, timeoutSec }, { abortSignal }) => waitForDownloads(
        sidecarRequest,
        taskIds,
        timeoutSec ?? 60,
        abortSignal,
      ),
    }),
    download_video: tool({
      description: "按网页或视频链接新建下载任务。Create a download task from a URL.",
      inputSchema: z.object({
        url: z.string().url().describe("视频或网页链接（http/https）"),
        quality: qualitySchema.optional(),
        audio_only: z.boolean().optional().describe("仅下载音频（MP3）"),
        download_subtitles: z.boolean().optional(),
      }),
      execute: (input, { abortSignal }) => startDownload(sidecarRequest, input, options, abortSignal),
    }),
    run_post_process: tool({
      description: "对已完成的下载任务运行后处理；不传 steps 时使用设置中的默认步骤。Run post-processing on a completed task.",
      inputSchema: z.object({
        taskId: z.string().min(1),
        steps: z.array(z.object({
          name: z.string().min(1),
          params: z.record(z.unknown()).optional(),
        })).optional(),
      }),
      execute: async ({ taskId, steps }) => sidecarRequest("harness.run", { taskId, ...(steps ? { steps } : {}) }),
    }),
    get_post_process_status: tool({
      description: "查询后处理进度：传 runId 查单次运行，传 taskId 查该任务最近的运行。Get post-processing status.",
      inputSchema: z.object({
        runId: z.string().min(1).optional(),
        taskId: z.string().min(1).optional(),
      }),
      execute: async ({ runId, taskId }) => runId
        ? sidecarRequest("harness.getRun", { runId })
        : sidecarRequest("harness.listRuns", { ...(taskId ? { taskId } : {}), limit: 5 }),
    }),
    cancel_post_process: tool({
      description: "停止一次正在运行的后处理。Cancel a running post-processing run.",
      inputSchema: z.object({ runId: z.string().min(1) }),
      execute: async ({ runId }) => sidecarRequest("harness.cancelRun", { runId }),
    }),
    read_post_process_text: tool({
      description: "读取一次后处理运行生成的转写或简报正文。Read the transcript or summary text from a post-processing run.",
      inputSchema: z.object({
        runId: z.string().min(1),
        kind: z.enum(["transcript", "summary"]),
        offset: z.number().int().min(0).optional().describe("从第几个字符开始，默认 0"),
        maxChars: z.number().int().min(1).max(READ_TEXT_MAX).optional().describe("最多返回多少字符，默认 8000"),
      }),
      execute: async ({ runId, kind, offset, maxChars }) => {
        const run = (await sidecarRequest("harness.getRun", { runId })) as Record<string, unknown> | null;
        const workDir = text(run?.work_dir);
        if (!run || !workDir) throw new Error("找不到这次后处理运行");
        const artifact = [...runArtifacts(run)].reverse().find((item) => item.kind === kind && text(item.path));
        const filePath = text(artifact?.path);
        if (!filePath || !insideDir(filePath, workDir)) throw new Error(kind === "transcript" ? "这次运行还没有转写" : "这次运行还没有简报");
        let body = "";
        try {
          body = fs.readFileSync(filePath, "utf8");
        } catch {
          throw new Error(kind === "transcript" ? "这次运行还没有转写" : "这次运行还没有简报");
        }
        const start = offset ?? 0;
        const limit = maxChars ?? READ_TEXT_LIMIT;
        const slice = body.slice(start, start + limit);
        return { runId, kind, offset: start, text: slice, truncated: start + slice.length < body.length, totalChars: body.length };
      },
    }),
    manage_task: tool({
      description: "控制下载任务：暂停、继续、取消、重试、删除单个任务，或全部暂停、全部继续、清理已完成。Control download tasks.",
      inputSchema: z.object({
        action: z.enum(["pause", "resume", "cancel", "retry", "remove", "pause_all", "resume_all", "clear_finished"]),
        taskId: z.string().min(1).optional().describe("单任务操作（pause/resume/cancel/retry/remove）必填"),
      }),
      execute: async ({ action, taskId }) => {
        switch (action) {
          case "pause":
            if (!taskId) throw new Error("暂停任务需要提供 taskId");
            return sidecarRequest("download.pause", { taskId });
          case "resume":
            if (!taskId) throw new Error("继续任务需要提供 taskId");
            return sidecarRequest("download.resume", { taskId });
          case "cancel":
            if (!taskId) throw new Error("取消任务需要提供 taskId");
            return sidecarRequest("download.cancel", { taskId });
          case "retry":
            if (!taskId) throw new Error("重试任务需要提供 taskId");
            return sidecarRequest("download.retry", { taskId });
          case "remove":
            if (!taskId) throw new Error("删除任务需要提供 taskId");
            return sidecarRequest("download.remove", { taskId });
          case "pause_all":
            return sidecarRequest("download.pauseAll", {});
          case "resume_all":
            return sidecarRequest("download.resumeAll", {});
          case "clear_finished":
            return sidecarRequest("download.clearFinished", {});
          default: {
            const exhaustive: never = action;
            return exhaustive;
          }
        }
      },
    }),
    list_history: tool({
      description: "查看历史下载记录（可按关键词筛选）。List download history.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe("默认 20"),
        query: z.string().max(200).optional(),
      }),
      execute: async ({ limit, query }) => sidecarRequest("history.list", {
        limit: limit ?? 20,
        offset: 0,
        ...(query?.trim() ? { query: query.trim() } : {}),
      }),
    }),
    get_settings: tool({
      description: "查看当前下载与后处理设置（下载目录、默认画质、字幕、代理、自动后处理步骤等）。View app settings.",
      inputSchema: z.object({}),
      execute: async () => {
        const raw = (await sidecarRequest("settings.get", {})) as Record<string, unknown> | null;
        if (!raw || typeof raw !== "object") return {};
        return {
          download_dir: raw.download_dir,
          default_quality: raw.default_quality,
          download_subtitles: raw.download_subtitles,
          concurrent_downloads: raw.concurrent_downloads,
          proxy_enabled: raw.proxy_enabled,
          proxy_url: raw.proxy_url,
          harness_auto_run: raw.harness_auto_run,
          harness_steps: raw.harness_steps,
          theme_mode: raw.theme_mode,
          cookies_from_browser: raw.cookies_from_browser,
        };
      },
    }),
    update_settings: tool({
      description: "修改下载与后处理设置（只传需要改的字段）。Update download or post-processing settings.",
      inputSchema: z.object({
        download_dir: z.string().min(1).optional(),
        default_quality: qualitySchema.optional(),
        download_subtitles: z.boolean().optional(),
        concurrent_downloads: z.number().int().min(1).max(10).optional(),
        proxy_enabled: z.boolean().optional(),
        proxy_url: z.string().optional(),
        harness_auto_run: z.boolean().optional(),
        harness_steps: z.array(z.object({
          name: z.string().min(1),
          params: z.record(z.unknown()).optional(),
        })).max(20).optional(),
        cookies_from_browser: z.enum(["", ...COOKIE_BROWSERS]).optional().describe("用户明确同意后才设置。Use browser login state only after the user agrees."),
      }),
      execute: async (patch) => {
        const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
        if (!entries.length) throw new Error("请至少指定一项需要修改的设置");
        return sidecarRequest("settings.update", Object.fromEntries(entries));
      },
    }),
    open_output: tool({
      description: "在文件夹中显示或直接打开已下载的视频文件或后处理产物目录。Open a completed task file or post-processing folder.",
      inputSchema: z.object({
        taskId: z.string().min(1).optional(),
        runId: z.string().min(1).optional(),
        reveal: z.boolean().optional().describe("默认 true（在文件夹中显示）；false 为直接打开"),
      }),
      execute: async ({ taskId, runId, reveal }) => {
        if (!options.openPath) throw new Error("当前环境不支持打开本地文件");
        const showInFolder = reveal ?? true;
        if (runId) {
          const run = (await sidecarRequest("harness.getRun", { runId })) as { work_dir?: unknown } | null;
          const workDir = text(run?.work_dir);
          if (!workDir) throw new Error("找不到该后处理运行的产物目录");
          await options.openPath(workDir, showInFolder);
          return { opened: workDir, reveal: showInFolder };
        }
        if (taskId) {
          const tasks = summarizeTasks(await sidecarRequest("app.getSnapshot", {}));
          const found = tasks.find((item) => item.id === taskId);
          if (!found?.file_path) throw new Error("该任务尚未生成可打开的本地文件");
          await options.openPath(found.file_path, showInFolder);
          return { opened: found.file_path, reveal: showInFolder };
        }
        throw new Error("请提供 taskId 或 runId");
      },
    }),
  };
}

export type AgentTools = ReturnType<typeof createAgentTools>;

function normalizeBaseUrl(raw: string): string {
  const value = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("请填写有效的服务地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("服务地址需以 http:// 或 https:// 开头");
  }
  return value;
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header || "");
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "600",
};

function sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function friendlyStreamError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/401|unauthorized|api key/i.test(message)) return "模型服务拒绝了请求，请检查 API Key";
  if (/404|not found|does not exist/i.test(message)) return "找不到该模型，请检查服务地址与模型名称";
  if (/cannot connect|ECONNREFUSED|fetch failed|ENOTFOUND|network/i.test(message)) return "无法连接模型服务，请检查服务地址";
  return "助手暂时无法回复，请稍后重试";
}

export function createSearchWaiter(subscribe: SubscribeSidecarEvents): WaitForSearchResult {
  return (searchId, timeoutMs, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("搜索已取消"));
      return;
    }
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      unsubscribe?.();
      finish();
    };
    const onAbort = () => settle(() => reject(new Error("搜索已取消")));
    const timer = setTimeout(() => settle(() => reject(new Error("搜索超时"))), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = subscribe((event) => {
      if (event.event === SEARCH_RESULT_EVENT && event.payload?.searchId === searchId) {
        settle(() => resolve(event.payload));
      }
    });
    if (settled) unsubscribe();
  });
}

export function createParseWaiter(subscribe: SubscribeSidecarEvents): WaitForParseResult {
  const early = new Map<string, unknown>();
  subscribe((event) => {
    if (event.event !== PARSE_RESULT_EVENT) return;
    const parseId = text(event.payload?.parseId);
    if (parseId && !early.has(parseId)) early.set(parseId, event.payload);
  });
  return (parseId, timeoutMs, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("解析已取消"));
      return;
    }
    const buffered = early.get(parseId);
    if (buffered) {
      early.delete(parseId);
      resolve(buffered);
      return;
    }
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      unsubscribe?.();
      finish();
    };
    const onAbort = () => settle(() => reject(new Error("解析已取消")));
    const timer = setTimeout(() => settle(() => reject(new Error("解析超时"))), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = subscribe((event) => {
      if (event.event === PARSE_RESULT_EVENT && event.payload?.parseId === parseId) {
        early.delete(parseId);
        settle(() => resolve(event.payload));
      }
    });
    if (settled) unsubscribe();
  });
}

export type AgentChatServiceOptions = {
  dataDir: string;
  codec: SecretCodec;
  sidecarRequest: SidecarRequest;
  onSidecarEvent?: SubscribeSidecarEvents;
  openPath?: OpenOutputPath;
  skillText?: string;
  createModel?: (config: { baseUrl: string; model: string; apiKey: string }) => LanguageModel;
  log?: (message: string) => void;
  directDownloadTimeoutSec?: number;
  downloadWaitPollMs?: number;
};

export class AgentChatService {
  private readonly configPath: string;
  private readonly token = randomBytes(32).toString("hex");
  private readonly tools: AgentTools;
  private readonly toolOptions: AgentToolsOptions;
  private readonly inflight = new Set<AbortController>();
  private server: http.Server | null = null;
  private starting: Promise<AgentChatEndpoint> | null = null;
  private closed = false;

  constructor(private readonly options: AgentChatServiceOptions) {
    this.configPath = path.join(options.dataDir, CONFIG_FILE);
    const subscribe = options.onSidecarEvent;
    this.toolOptions = {
      ...(subscribe ? { waitForSearchResult: createSearchWaiter(subscribe), waitForParseResult: createParseWaiter(subscribe) } : {}),
      ...(options.openPath ? { openPath: options.openPath } : {}),
    };
    this.tools = createAgentTools(options.sidecarRequest, this.toolOptions);
  }

  getConfig(): AgentChatConfig {
    const stored = this.readStored();
    return { baseUrl: stored.baseUrl, model: stored.model, hasApiKey: Boolean(stored.apiKeyEnc) };
  }

  saveConfig(input: AgentChatConfigInput): AgentChatConfig {
    const model = typeof input?.model === "string" ? input.model.trim() : "";
    const baseUrl = normalizeBaseUrl(typeof input?.baseUrl === "string" ? input.baseUrl : "");
    if (!model) throw new Error("请填写模型名称");
    const previous = this.readStored();
    const next: StoredConfig = { baseUrl, model };
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (apiKey) {
      Object.assign(next, this.encryptKey(apiKey));
    } else if (!input.clearApiKey && previous.apiKeyEnc) {
      next.apiKeyEnc = previous.apiKeyEnc;
      next.apiKeyEncoding = previous.apiKeyEncoding;
    }
    fs.mkdirSync(this.options.dataDir, { recursive: true });
    const temp = `${this.configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.configPath);
    fs.chmodSync(this.configPath, 0o600);
    return this.getConfig();
  }

  async getEndpoint(): Promise<AgentChatEndpoint> {
    if (this.closed) throw new Error("助手服务已关闭");
    this.starting ??= this.listen().catch((error: unknown) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.inflight) controller.abort();
    this.inflight.clear();
    const server = this.server;
    this.server = null;
    this.starting = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private listen(): Promise<AgentChatEndpoint> {
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        this.options.log?.(`助手请求失败: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) sendJson(res, 500, { error: "助手暂时无法回复，请稍后重试" });
        else res.end();
      });
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, AGENT_CHAT_HOST, () => {
        server.off("error", reject);
        if (this.closed) {
          server.close();
          reject(new Error("助手服务已关闭"));
          return;
        }
        this.server = server;
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        resolve({ url: `http://${AGENT_CHAT_HOST}:${port}${AGENT_CHAT_PATH}`, token: this.token });
      });
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = new URL(req.url || "/", `http://${AGENT_CHAT_HOST}`).pathname;
    if (pathname !== AGENT_CHAT_PATH) return sendJson(res, 404, { error: "not_found" });
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
    if (!bearerMatches(req.headers.authorization, this.token)) return sendJson(res, 401, { error: "unauthorized" });

    let messages: UIMessage[];
    try {
      const body = JSON.parse(await readBody(req)) as { messages?: unknown };
      if (!Array.isArray(body?.messages)) throw new Error("messages");
      messages = body.messages as UIMessage[];
    } catch {
      return sendJson(res, 400, { error: "请求内容无效" });
    }

    const controller = new AbortController();
    this.inflight.add(controller);
    res.on("close", () => {
      controller.abort();
      this.inflight.delete(controller);
    });

    const stored = this.readStored();
    const configured = Boolean(stored.baseUrl && stored.model);
    const route = routeChatTurn(lastUserText(messages), configured);
    switch (route.kind) {
      case "need-model":
        return this.streamDirect(res, (writer) => writeText(writer, NEED_MODEL_TEXT));
      case "direct-download":
        return this.streamDirect(res, (writer) => this.downloadLinks(writer, messages, route, stored, configured, controller.signal));
      case "model":
        break;
      default: {
        const exhaustive: never = route;
        return exhaustive;
      }
    }

    const result = streamText({
      model: this.resolveModel(stored),
      system: buildSystemPrompt(this.options.skillText),
      messages: await convertToModelMessages(messages, { tools: this.tools, ignoreIncompleteToolCalls: true }),
      tools: this.tools,
      stopWhen: stepCountIs(AGENT_CHAT_MAX_STEPS),
      abortSignal: controller.signal,
      onError: ({ error }) => {
        this.options.log?.(`助手回复失败: ${error instanceof Error ? error.name : "error"}`);
      },
    });
    result.pipeUIMessageStreamToResponse(res, {
      headers: CORS_HEADERS,
      onError: friendlyStreamError,
    });
  }

  /** 不经模型、直接回复的流；与模型回复使用同一种消息格式。 */
  private streamDirect(res: http.ServerResponse, run: (writer: UIMessageStreamWriter) => Promise<void> | void): void {
    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        writer.write({ type: "start" });
        await run(writer);
        writer.write({ type: "finish" });
      },
      onError: (error) => {
        this.options.log?.(`助手直接回复失败: ${error instanceof Error ? error.name : "error"}`);
        return "助手暂时无法回复，请稍后重试";
      },
    });
    void pipeUIMessageStreamToResponse({ response: res, stream, headers: CORS_HEADERS });
  }

  private resolveModel(stored: StoredConfig): LanguageModel {
    const apiKey = this.decryptKey(stored) || "ollama";
    return this.options.createModel
      ? this.options.createModel({ baseUrl: stored.baseUrl, model: stored.model, apiKey })
      : createOpenAI({ baseURL: stored.baseUrl, apiKey }).chat(stored.model);
  }

  private async downloadLinks(
    writer: UIMessageStreamWriter,
    messages: UIMessage[],
    route: Extract<ChatRoute, { kind: "direct-download" }>,
    stored: StoredConfig,
    configured: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const { urls, options } = route.request;
    const enqueueFailed: DirectDownloadOutcome["enqueueFailed"] = [];
    const playlists: PlaylistPreview[] = [];
    const taskIds: string[] = [];
    const urlsByTask = new Map<string, string>();
    writer.write({ type: "start-step" });
    for (const [index, url] of urls.entries()) {
      if (signal.aborted) return;
      const toolCallId = `link-${randomBytes(6).toString("hex")}-${index}`;
      writer.write({ type: "tool-input-available", toolCallId, toolName: "download_video", input: { url, ...options } });
      try {
        const output = await startDownload(this.options.sidecarRequest, { url, ...options }, this.toolOptions, signal);
        writer.write({ type: "tool-output-available", toolCallId, output });
        if ("kind" in output) {
          playlists.push(output);
        } else if (output.taskIds.length === 0) {
          enqueueFailed.push({ url, error: "加入下载失败" });
        } else {
          for (const taskId of output.taskIds) {
            taskIds.push(taskId);
            urlsByTask.set(taskId, url);
          }
        }
      } catch (error) {
        const errorText = error instanceof Error && error.message ? error.message : "加入下载失败";
        writer.write({ type: "tool-output-error", toolCallId, errorText });
        enqueueFailed.push({ url, error: errorText });
      }
    }
    writer.write({ type: "finish-step" });
    if (signal.aborted) return;

    let tasks: TaskSummary[] = [];
    let timedOut = false;
    if (taskIds.length > 0) {
      try {
        const waited = await waitForDownloads(
          this.options.sidecarRequest,
          taskIds,
          this.options.directDownloadTimeoutSec ?? DIRECT_DOWNLOAD_TIMEOUT_SEC,
          signal,
          this.options.downloadWaitPollMs ?? DOWNLOAD_WAIT_POLL_MS,
        );
        tasks = waited.tasks;
        timedOut = waited.timedOut;
      } catch {
        if (signal.aborted) return;
        throw new Error("等待下载失败");
      }
    }
    if (signal.aborted) return;

    const outcome: DirectDownloadOutcome = { enqueueFailed, playlists, tasks, timedOut };
    if (downloadFailed(outcome) && configured) {
      await this.continueWithModel(writer, messages, stored, outcome, urlsByTask, signal);
      return;
    }
    writer.write({ type: "start-step" });
    writeText(writer, linkSummary(outcome, route.extraUnconfiguredNote));
    writer.write({ type: "finish-step" });
  }

  private async continueWithModel(
    writer: UIMessageStreamWriter,
    messages: UIMessage[],
    stored: StoredConfig,
    outcome: DirectDownloadOutcome,
    urlsByTask: Map<string, string>,
    signal: AbortSignal,
  ): Promise<void> {
    const withNote: UIMessage[] = [
      ...messages,
      { id: "download-outcome", role: "user", parts: [{ type: "text", text: outcomeNote(outcome, urlsByTask) }] },
    ];
    const result = streamText({
      model: this.resolveModel(stored),
      system: buildSystemPrompt(this.options.skillText),
      messages: await convertToModelMessages(withNote, { tools: this.tools, ignoreIncompleteToolCalls: true }),
      tools: this.tools,
      stopWhen: stepCountIs(AGENT_CHAT_MAX_STEPS),
      abortSignal: signal,
      onError: ({ error }) => {
        this.options.log?.(`助手回复失败: ${error instanceof Error ? error.name : "error"}`);
      },
    });
    const reader = result.toUIMessageStream({ sendStart: false, sendFinish: false, onError: friendlyStreamError }).getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) writer.write(value);
    }
  }

  private readStored(): StoredConfig {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, "utf8")) as Partial<StoredConfig>;
      return {
        baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : "",
        model: typeof raw.model === "string" ? raw.model : "",
        ...(typeof raw.apiKeyEnc === "string" && raw.apiKeyEnc
          ? { apiKeyEnc: raw.apiKeyEnc, apiKeyEncoding: raw.apiKeyEncoding === "base64" ? "base64" : "safeStorage" }
          : {}),
      };
    } catch {
      return { baseUrl: "", model: "" };
    }
  }

  private encryptKey(apiKey: string): Pick<StoredConfig, "apiKeyEnc" | "apiKeyEncoding"> {
    if (this.options.codec.isEncryptionAvailable()) {
      return { apiKeyEnc: this.options.codec.encryptString(apiKey).toString("base64"), apiKeyEncoding: "safeStorage" };
    }
    return { apiKeyEnc: Buffer.from(apiKey, "utf8").toString("base64"), apiKeyEncoding: "base64" };
  }

  private decryptKey(stored: StoredConfig): string {
    if (!stored.apiKeyEnc) return "";
    try {
      const bytes = Buffer.from(stored.apiKeyEnc, "base64");
      return stored.apiKeyEncoding === "base64"
        ? bytes.toString("utf8")
        : this.options.codec.decryptString(bytes);
    } catch {
      this.options.log?.("助手 API Key 无法解密，将按未填写处理");
      return "";
    }
  }
}
