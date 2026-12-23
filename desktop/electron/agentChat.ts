/** 应用内下载助手：配置存储与仅限本机的流式对话端点。 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";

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
export const AGENT_CHAT_MAX_STEPS = 6;
const CONFIG_FILE = "agent-chat.json";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_LISTED_TASKS = 30;
export const MAX_CHAT_URLS = 20;
const URL_PATTERN = /https?:\/\/[^\s<>"'`，。！？；：、（）【】《》「」]+/gi;
const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}'"]+$/;
const FILLER_PATTERN = /[\s\p{P}\p{S}]+/gu;
const NEED_MODEL_TEXT = "直接粘贴视频链接即可开始下载。查看任务、后处理等其他操作需要先在“模型配置”中填写服务地址和模型名称。";

export type SidecarRequest = (method: string, payload: Record<string, unknown>) => Promise<unknown>;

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
  "你是 Downany · 百纳 的下载助手，帮助用户下载视频并对已下载的文件做后处理。",
  "能力：查看最近的下载任务、按链接新建下载（可选画质、仅音频、字幕）、查看可用的后处理步骤、对已完成的任务运行后处理（读取媒体信息、提取音频、剪辑、抽帧、语音转文字、生成简报、整理文件等），以及查询或停止后处理。",
  "只通过提供的工具操作，不要编造任务编号或结果；需要任务编号时先查询任务列表。回答简洁，默认使用用户的语言。",
  "You are the Downany download assistant. Use the provided tools to list tasks, start downloads, and run or inspect post-processing. Never invent task IDs; reply concisely in the user's language.",
].join("\n");

const qualitySchema = z.enum(["best", "1080p", "720p", "480p", "360p"]);

type SnapshotTask = {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  platform?: unknown;
  file_path?: unknown;
  created_at?: unknown;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function summarizeTasks(snapshot: unknown): Array<{
  id: string; title: string; status: string; platform: string; file_path: string;
}> {
  const tasks = (snapshot as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return [];
  return (tasks as SnapshotTask[])
    .filter((task) => typeof task?.id === "string")
    .map((task, index) => ({ task, index, created: Date.parse(text(task.created_at)) || 0 }))
    .sort((a, b) => b.created - a.created || b.index - a.index)
    .slice(0, MAX_LISTED_TASKS)
    .map(({ task }) => ({
      id: text(task.id),
      title: text(task.title),
      status: text(task.status),
      platform: text(task.platform),
      file_path: text(task.file_path),
    }));
}

export function extractUrls(value: string): string[] {
  const urls: string[] = [];
  for (const match of value.matchAll(URL_PATTERN)) {
    const url = match[0].replace(TRAILING_URL_PUNCTUATION, "");
    if (!/^https?:\/\/[^/?#]+/i.test(url) || urls.includes(url)) continue;
    urls.push(url);
    if (urls.length >= MAX_CHAT_URLS) break;
  }
  return urls;
}

function lastUserText(messages: UIMessage[]): string {
  const last = [...messages].reverse().find((message) => message?.role === "user");
  if (!last || !Array.isArray(last.parts)) return "";
  return last.parts.map((part) => (part?.type === "text" ? part.text : "")).join("\n");
}

function onlyLinks(value: string, urls: string[]): boolean {
  return urls.reduce((rest, url) => rest.split(url).join(" "), value).replace(FILLER_PATTERN, "") === "";
}

export type DownloadToolOutput = { url: string; taskIds: string[] };

function createdTaskIds(response: unknown): string[] {
  const ids = (response as { taskIds?: unknown } | null)?.taskIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "") : [];
}

type DownloadInput = {
  url: string;
  quality?: z.infer<typeof qualitySchema>;
  audio_only?: boolean;
  download_subtitles?: boolean;
};

async function startDownload(
  sidecarRequest: SidecarRequest,
  { url, quality, audio_only, download_subtitles }: DownloadInput,
): Promise<DownloadToolOutput> {
  if (!/^https?:\/\//i.test(url)) throw new Error("仅支持 http(s) 链接");
  const taskOptions: Record<string, unknown> = {};
  if (quality) taskOptions.quality = quality;
  if (audio_only) taskOptions.postprocessing = "mp3";
  if (download_subtitles !== undefined) taskOptions.download_subtitles = download_subtitles;
  const created = await sidecarRequest("download.createTasks", {
    urls: [url],
    items: [{ url }],
    ...(Object.keys(taskOptions).length ? { task_options: taskOptions } : {}),
  });
  return { url, taskIds: createdTaskIds(created) };
}

function writeText(writer: UIMessageStreamWriter, value: string): void {
  const id = `text-${randomBytes(6).toString("hex")}`;
  writer.write({ type: "text-start", id });
  writer.write({ type: "text-delta", id, delta: value });
  writer.write({ type: "text-end", id });
}

function linkSummary(started: number, failed: number, withNote: boolean): string {
  const lines: string[] = [];
  if (started) lines.push(`已开始下载 ${started} 个链接，进度会显示在下方。`);
  if (failed) lines.push(`有 ${failed} 个链接未能加入下载，请检查链接后重试。`);
  if (withNote) lines.push("消息里的其他要求需要先在“模型配置”中设置模型才能处理。");
  return lines.join("\n");
}

export function createAgentTools(sidecarRequest: SidecarRequest) {
  return {
    list_processors: tool({
      description: "列出可用的下载后处理步骤及其参数。List available post-processing steps.",
      inputSchema: z.object({}),
      execute: async () => sidecarRequest("harness.listProcessors", {}),
    }),
    list_tasks: tool({
      description: "列出最近的下载任务（最多 30 条，最新在前）。List recent download tasks.",
      inputSchema: z.object({}),
      execute: async () => summarizeTasks(await sidecarRequest("app.getSnapshot", {})),
    }),
    download_video: tool({
      description: "按网页或视频链接新建下载任务。Create a download task from a URL.",
      inputSchema: z.object({
        url: z.string().url().describe("视频或网页链接（http/https）"),
        quality: qualitySchema.optional(),
        audio_only: z.boolean().optional().describe("仅下载音频（MP3）"),
        download_subtitles: z.boolean().optional(),
      }),
      execute: (input) => startDownload(sidecarRequest, input),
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

export type AgentChatServiceOptions = {
  dataDir: string;
  codec: SecretCodec;
  sidecarRequest: SidecarRequest;
  createModel?: (config: { baseUrl: string; model: string; apiKey: string }) => LanguageModel;
  log?: (message: string) => void;
};

export class AgentChatService {
  private readonly configPath: string;
  private readonly token = randomBytes(32).toString("hex");
  private readonly tools: AgentTools;
  private readonly inflight = new Set<AbortController>();
  private server: http.Server | null = null;
  private starting: Promise<AgentChatEndpoint> | null = null;
  private closed = false;

  constructor(private readonly options: AgentChatServiceOptions) {
    this.configPath = path.join(options.dataDir, CONFIG_FILE);
    this.tools = createAgentTools(options.sidecarRequest);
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
    const userText = lastUserText(messages);
    const urls = extractUrls(userText);
    const linksOnly = urls.length > 0 && onlyLinks(userText, urls);
    if (linksOnly || (urls.length > 0 && !configured)) {
      return this.streamDirect(res, (writer) => this.downloadLinks(writer, urls, controller.signal, !linksOnly));
    }
    if (!configured) return this.streamDirect(res, (writer) => writeText(writer, NEED_MODEL_TEXT));

    const apiKey = this.decryptKey(stored) || "ollama";
    const model = this.options.createModel
      ? this.options.createModel({ baseUrl: stored.baseUrl, model: stored.model, apiKey })
      : createOpenAI({ baseURL: stored.baseUrl, apiKey }).chat(stored.model);
    const result = streamText({
      model,
      system: AGENT_SYSTEM_PROMPT,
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

  private async downloadLinks(writer: UIMessageStreamWriter, urls: string[], signal: AbortSignal, withNote: boolean): Promise<void> {
    let started = 0;
    let failed = 0;
    writer.write({ type: "start-step" });
    for (const [index, url] of urls.entries()) {
      if (signal.aborted) return;
      const toolCallId = `link-${randomBytes(6).toString("hex")}-${index}`;
      writer.write({ type: "tool-input-available", toolCallId, toolName: "download_video", input: { url } });
      try {
        const output = await startDownload(this.options.sidecarRequest, { url });
        writer.write({ type: "tool-output-available", toolCallId, output });
        started += 1;
      } catch (error) {
        const errorText = error instanceof Error && error.message ? error.message : "加入下载失败";
        writer.write({ type: "tool-output-error", toolCallId, errorText });
        failed += 1;
      }
    }
    writer.write({ type: "finish-step" });
    writer.write({ type: "start-step" });
    writeText(writer, linkSummary(started, failed, withNote));
    writer.write({ type: "finish-step" });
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
