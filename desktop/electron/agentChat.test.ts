// @vitest-environment node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_CHAT_MAX_STEPS,
  AgentChatService,
  buildSystemPrompt,
  createAgentTools,
  createParseWaiter,
  createSearchWaiter,
  extractUrls,
  routeChatTurn,
  summarizeTasks,
  type SecretCodec,
  type SidecarRequest,
} from "./agentChat";

const SECRET = "sk-test-secret-value";
const codec: SecretCodec = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`enc:${[...value].reverse().join("")}`),
  decryptString: (value) => [...value.toString().slice(4)].reverse().join(""),
};
const toolOptions = { toolCallId: "call-1", messages: [] };
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

let dataDir: string;
let service: AgentChatService | undefined;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "downany-agent-chat-"));
});

afterEach(async () => {
  await service?.close();
  service = undefined;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function create(sidecarRequest: SidecarRequest = vi.fn(), overrides: Partial<ConstructorParameters<typeof AgentChatService>[0]> = {}) {
  service = new AgentChatService({ dataDir, codec, sidecarRequest, ...overrides });
  return service;
}

async function post(chat: AgentChatService, text: string): Promise<Response> {
  const { url, token } = await chat.getEndpoint();
  return fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text }] }] }),
  });
}

function sseChunks(body: string): Array<Record<string, unknown>> {
  return body.split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

function completingSidecar(status = "completed", errorCode = "") {
  const tasks: Array<Record<string, unknown>> = [];
  return vi.fn<SidecarRequest>(async (method, payload) => {
    if (method === "download.createTasks") {
      const [url] = payload.urls as string[];
      if (url.includes("broken")) throw new Error("没有有效的 URL");
      const id = `task-${url.replace(/\/$/, "").slice(-1)}`;
      tasks.push({
        id, title: url, status, platform: "youtube", file_path: status === "completed" ? `/dl/${id}.mp4` : "",
        error_code: errorCode, created_at: new Date().toISOString(),
      });
      return { taskIds: [id] };
    }
    if (method === "app.getSnapshot") return { tasks: [...tasks] };
    if (method === "download.parseUrls") return { parseId: "p1" };
    return {};
  });
}

describe("extractUrls", () => {
  it.each([
    ["https://youtu.be/a", ["https://youtu.be/a"]],
    ["看看 https://youtu.be/a，还有http://example.com/v?id=1。", ["https://youtu.be/a", "http://example.com/v?id=1"]],
    ["(https://example.com/x) https://example.com/x", ["https://example.com/x"]],
    ["ftp://example.com/a www.example.com 没有链接", []],
    [
      "https://download.samplelib.com/mp4/sample-10s.mp4https://download.samplelib.com/mp4/sample-15s.mp4",
      ["https://download.samplelib.com/mp4/sample-10s.mp4", "https://download.samplelib.com/mp4/sample-15s.mp4"],
    ],
    ["https://example.com/watch?url=https://cdn.example.com/v.mp4", ["https://example.com/watch?url=https://cdn.example.com/v.mp4"]],
  ])("extracts %j", (input, expected) => {
    expect(extractUrls(input)).toEqual(expected);
  });

  it("caps the result at 20 links", () => {
    const text = Array.from({ length: 25 }, (_, i) => `https://example.com/${i}`).join(" ");
    expect(extractUrls(text)).toHaveLength(20);
    expect(extractUrls(text).at(-1)).toBe("https://example.com/19");
  });
});

describe("agent chat config", () => {
  it("stores the API key encrypted and never returns it to the renderer", () => {
    const chat = create();
    expect(chat.getConfig()).toEqual({ baseUrl: "", model: "", hasApiKey: false });
    const saved = chat.saveConfig({ baseUrl: "https://api.example.com/v1/", model: " gpt-test ", apiKey: SECRET });
    expect(saved).toEqual({ baseUrl: "https://api.example.com/v1", model: "gpt-test", hasApiKey: true });
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    const file = path.join(dataDir, "agent-chat.json");
    expect(fs.readFileSync(file, "utf8")).not.toContain(SECRET);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).apiKeyEncoding).toBe("safeStorage");
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("keeps the saved key when none is provided and clears it only on request", () => {
    const chat = create();
    chat.saveConfig({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen", apiKey: SECRET });
    expect(chat.saveConfig({ baseUrl: "http://127.0.0.1:11434/v1", model: "llama", apiKey: "" }).hasApiKey).toBe(true);
    expect(chat.saveConfig({ baseUrl: "http://127.0.0.1:11434/v1", model: "llama", clearApiKey: true }).hasApiKey).toBe(false);
  });

  it("marks the base64 fallback when system encryption is unavailable", () => {
    const chat = create(vi.fn(), { codec: { ...codec, isEncryptionAvailable: () => false } });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "m", apiKey: SECRET });
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "agent-chat.json"), "utf8"));
    expect(stored.apiKeyEncoding).toBe("base64");
    expect(stored.apiKeyEnc).not.toContain(SECRET);
  });

  it.each([
    [{ baseUrl: "", model: "m" }, "服务地址"],
    [{ baseUrl: "ftp://example.com", model: "m" }, "http"],
    [{ baseUrl: "https://example.com", model: "  " }, "模型名称"],
  ])("rejects invalid input %j", (input, message) => {
    expect(() => create().saveConfig(input)).toThrow(message);
  });
});

describe("agent chat loopback endpoint", () => {
  it("only serves authorized POST requests on 127.0.0.1", async () => {
    const { url, token } = await create().getEndpoint();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/chat$/);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const body = JSON.stringify({ messages: [] });
    expect((await fetch(url, { method: "POST", body })).status).toBe(401);
    expect((await fetch(url, { method: "POST", body, headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(url.replace("/api/chat", "/other"), { method: "POST", headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
    expect((await fetch(url, { method: "OPTIONS" })).status).toBe(204);
    const invalid = await fetch(url, { method: "POST", body: "{}", headers: { Authorization: `Bearer ${token}` } });
    expect(invalid.status).toBe(400);
  });

  it("starts downloads for a links-only message without a model", async () => {
    const sidecarRequest = completingSidecar();
    const createModel = vi.fn();
    const stream = await post(create(sidecarRequest, { createModel }),
      "https://youtu.be/a\nhttps://example.com/v/b，https://youtu.be/a https://broken.example/x");
    expect(stream.status).toBe(200);
    const body = await stream.text();
    expect(createModel).not.toHaveBeenCalled();
    expect(vi.mocked(sidecarRequest).mock.calls.filter(([method]) => method === "download.createTasks").map(([, payload]) => payload.urls)).toEqual([
      ["https://youtu.be/a"],
      ["https://example.com/v/b"],
      ["https://broken.example/x"],
    ]);
    const chunks = sseChunks(body);
    expect(chunks.filter((chunk) => chunk.type === "tool-input-available")).toEqual([
      expect.objectContaining({ toolName: "download_video", input: { url: "https://youtu.be/a" } }),
      expect.objectContaining({ toolName: "download_video", input: { url: "https://example.com/v/b" } }),
      expect.objectContaining({ toolName: "download_video", input: { url: "https://broken.example/x" } }),
    ]);
    expect(chunks.filter((chunk) => chunk.type === "tool-output-available").map((chunk) => chunk.output)).toEqual([
      { url: "https://youtu.be/a", taskIds: ["task-a"] },
      { url: "https://example.com/v/b", taskIds: ["task-b"] },
    ]);
    expect(chunks.find((chunk) => chunk.type === "tool-output-error")).toMatchObject({ errorText: "没有有效的 URL" });
    expect(body).toContain("已下载完成 2 个链接");
    expect(body).toContain("有 1 个链接未能加入下载");
  });

  it("downloads links in a worded message when no model is configured", async () => {
    const sidecarRequest = completingSidecar();
    const body = await (await post(create(sidecarRequest), "帮我下载这个 https://youtu.be/a 要 720p")).text();
    expect(sidecarRequest).toHaveBeenCalledWith("download.createTasks", {
      urls: ["https://youtu.be/a"], items: [{ url: "https://youtu.be/a" }], expand_playlists: false, login_mode: "auto",
      task_options: { quality: "720p" },
    });
    expect(body).toContain("已下载完成 1 个链接");
    expect(body).not.toContain("模型配置");
  });

  it("guides the user when there is no link and no model", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>();
    const response = await post(create(sidecarRequest), "你好");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("直接粘贴视频链接");
    expect(body).toContain("模型配置");
    expect(sidecarRequest).not.toHaveBeenCalled();
  });

  it("skips the model for worded download requests when a model is configured", async () => {
    const sidecarRequest = completingSidecar();
    const createModel = vi.fn();
    const chat = create(sidecarRequest, { createModel });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "gpt-test" });
    const helpBody = await (await post(chat, "帮我下载 https://youtu.be/a")).text();
    expect(createModel).not.toHaveBeenCalled();
    expect(helpBody).toContain("已下载完成 1 个链接");
    expect(sidecarRequest).toHaveBeenCalledWith("download.createTasks", {
      urls: ["https://youtu.be/a"], items: [{ url: "https://youtu.be/a" }], expand_playlists: false, login_mode: "auto",
    });

    const audioBody = await (await post(chat, "只要音频 https://youtu.be/b")).text();
    expect(createModel).not.toHaveBeenCalled();
    expect(audioBody).toContain("已下载完成 1 个链接");
    expect(sidecarRequest).toHaveBeenCalledWith("download.createTasks", {
      urls: ["https://youtu.be/b"], items: [{ url: "https://youtu.be/b" }], expand_playlists: false, login_mode: "auto",
      task_options: { postprocessing: "mp3" },
    });
  });

  it("keeps using the model for non-download requests that include a link", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>();
    const model = new MockLanguageModelV3({
      doStream: async () => ({ stream: simulateReadableStream({ chunks: [
        { type: "text-start", id: "x" },
        { type: "text-delta", id: "x", delta: "这段视频的要点如下。" },
        { type: "text-end", id: "x" },
        { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
      ] satisfies LanguageModelV3StreamPart[], chunkDelayInMs: null }) }),
    });
    const createModel = vi.fn(() => model);
    const chat = create(sidecarRequest, { createModel });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "gpt-test" });
    const body = await (await post(chat, "总结这个视频 https://youtu.be/a")).text();
    expect(createModel).toHaveBeenCalledOnce();
    expect(body).toContain("这段视频的要点如下。");
    expect(sidecarRequest).not.toHaveBeenCalled();
  });

  it("downloads with the option line and asks before expanding a playlist", async () => {
    const tasks: Array<Record<string, unknown>> = [];
    const sidecarRequest = vi.fn<SidecarRequest>(async (method, payload) => {
      if (method === "download.parseUrls") return { parseId: "p1" };
      if (method === "app.getSnapshot") return { tasks: [...tasks] };
      if (method === "download.createTasks") {
        const [url] = payload.urls as string[];
        tasks.push({ id: "t1", title: url, status: "completed", platform: "youtube", file_path: "/dl/t1.mp4", error_code: "", created_at: new Date().toISOString() });
        return { taskIds: ["t1"] };
      }
      return {};
    });
    const handlers = new Set<(event: { event: string; payload: Record<string, unknown> }) => void>();
    const chat = create(sidecarRequest, {
      onSidecarEvent: (handler) => {
        handlers.add(handler);
        return () => { handlers.delete(handler); };
      },
    });
    const optionBody = await (await post(chat, "https://youtu.be/a\n下载选项：画质 720p，仅音频")).text();
    expect(optionBody).toContain("已下载完成 1 个链接");
    expect(sidecarRequest).toHaveBeenCalledWith("download.createTasks", {
      urls: ["https://youtu.be/a"],
      items: [{ url: "https://youtu.be/a" }],
      expand_playlists: false,
      login_mode: "auto",
      task_options: { quality: "720p", postprocessing: "mp3" },
    });

    const pending = post(chat, "https://www.youtube.com/playlist?list=PL1");
    await vi.waitFor(() => expect(sidecarRequest).toHaveBeenCalledWith("download.parseUrls", { urls: ["https://www.youtube.com/playlist?list=PL1"], allow_playlist: true, login_mode: "auto" }));
    for (const handler of [...handlers]) {
      handler({ event: "download.parseResult", payload: {
        parseId: "p1", ok: true, playlist: { title: "旅行合集" },
        entries: [
          { index: "1", title: "第一集", url: "https://youtu.be/one", available: "1" },
          { index: "2", title: "第二集", url: "https://youtu.be/two", available: "1" },
        ],
      } });
    }
    const playlistBody = await (await pending).text();
    expect(playlistBody).toContain("请在下方选择要下载的条目");
    expect(playlistBody).toContain("旅行合集");
    expect(sidecarRequest.mock.calls.filter(([method]) => method === "download.createTasks")).toHaveLength(1);
  });

  it("skips the model for links-only messages even when a model is configured", async () => {
    const sidecarRequest = completingSidecar();
    const createModel = vi.fn();
    const chat = create(sidecarRequest, { createModel });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "gpt-test" });
    const body = await (await post(chat, "  https://youtu.be/a  ")).text();
    expect(createModel).not.toHaveBeenCalled();
    expect(sidecarRequest).toHaveBeenCalledWith("app.getSnapshot", {});
    expect(body).toContain("已下载完成 1 个链接");
    expect(body).not.toContain("模型配置");
  });

  it("calls the model when a direct download cannot be queued and a model is configured", async () => {
    const sidecarRequest = completingSidecar();
    const model = new MockLanguageModelV3({
      doStream: async () => ({ stream: simulateReadableStream({ chunks: [
        { type: "text-start", id: "x" },
        { type: "text-delta", id: "x", delta: "这个链接没有加入下载，请换一个再试。" },
        { type: "text-end", id: "x" },
        { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
      ] satisfies LanguageModelV3StreamPart[], chunkDelayInMs: null }) }),
    });
    const createModel = vi.fn(() => model);
    const chat = create(sidecarRequest, { createModel });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "gpt-test" });
    const body = await (await post(chat, "https://broken.example/x")).text();
    expect(createModel).toHaveBeenCalledOnce();
    expect(body).toContain("这个链接没有加入下载，请换一个再试。");
  });

  it("calls the model after a direct download fails when a model is configured", async () => {
    const sidecarRequest = completingSidecar("failed", "network");
    const model = new MockLanguageModelV3({
      doStream: async () => ({ stream: simulateReadableStream({ chunks: [
        { type: "text-start", id: "x" },
        { type: "text-delta", id: "x", delta: "下载没有完成，我来重试。" },
        { type: "text-end", id: "x" },
        { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
      ] satisfies LanguageModelV3StreamPart[], chunkDelayInMs: null }) }),
    });
    const createModel = vi.fn(() => model);
    const chat = create(sidecarRequest, { createModel });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "gpt-test" });
    const body = await (await post(chat, "https://youtu.be/a")).text();
    expect(createModel).toHaveBeenCalledOnce();
    expect(body).toContain("下载没有完成，我来重试。");
    expect(body).not.toContain("已下载完成");
  });

  it("reports a failed direct download without calling the model when none is configured", async () => {
    const sidecarRequest = completingSidecar("failed", "network");
    const createModel = vi.fn();
    const body = await (await post(create(sidecarRequest, { createModel }), "https://youtu.be/a")).text();
    expect(createModel).not.toHaveBeenCalled();
    expect(body).toContain("有 1 个下载没有完成");
    expect(body).not.toContain("已下载完成");
  });

  it("says a download is still running when the wait times out", async () => {
    const sidecarRequest = completingSidecar("downloading");
    const createModel = vi.fn();
    const chat = create(sidecarRequest, { createModel, directDownloadTimeoutSec: 0 });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "gpt-test" });
    const body = await (await post(chat, "https://youtu.be/a")).text();
    expect(createModel).not.toHaveBeenCalled();
    expect(body).toContain("下载仍在进行");
    expect(body).not.toContain("已下载完成");
  });

  it("streams a multi-step reply that calls Sidecar through a tool", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>().mockResolvedValue({ tasks: [{ id: "t1", title: "视频", status: "completed" }] });
    const calls: LanguageModelV3StreamPart[][] = [
      [
        { type: "tool-call", toolCallId: "c1", toolName: "list_tasks", input: "{}" },
        { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage },
      ],
      [
        { type: "text-start", id: "x" },
        { type: "text-delta", id: "x", delta: "最近有 1 个任务" },
        { type: "text-end", id: "x" },
        { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
      ],
    ];
    const model = new MockLanguageModelV3({
      doStream: async () => ({ stream: simulateReadableStream({ chunks: calls.shift()!, chunkDelayInMs: null }) }),
    });
    const createModel = vi.fn(() => model);
    const chat = create(sidecarRequest, { createModel });
    chat.saveConfig({ baseUrl: "https://api.example.com/v1", model: "gpt-test", apiKey: SECRET });
    const { url, token } = await chat.getEndpoint();
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "最近的任务" }] }] }),
    });
    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain("tool-output-available");
    expect(stream).toContain("最近有 1 个任务");
    expect(sidecarRequest).toHaveBeenCalledWith("app.getSnapshot", {});
    expect(createModel).toHaveBeenCalledWith({ baseUrl: "https://api.example.com/v1", model: "gpt-test", apiKey: SECRET });
    expect(model.doStreamCalls).toHaveLength(2);
    expect(AGENT_CHAT_MAX_STEPS).toBe(12);
  });

  it("refuses new endpoints after close", async () => {
    const chat = create();
    await chat.getEndpoint();
    await chat.close();
    await expect(chat.getEndpoint()).rejects.toThrow();
  });
});

describe("agent tools", () => {
  it("map each tool to the matching Sidecar method", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>().mockResolvedValue({});
    const tools = createAgentTools(sidecarRequest);
    expect(Object.keys(tools).sort()).toEqual([
      "cancel_post_process",
      "download_video",
      "get_post_process_status",
      "get_settings",
      "list_history",
      "list_processors",
      "list_tasks",
      "manage_task",
      "open_output",
      "read_post_process_text",
      "run_post_process",
      "search_videos",
      "update_settings",
      "wait_for_downloads",
    ]);
    await tools.list_processors.execute!({}, toolOptions);
    sidecarRequest.mockResolvedValueOnce({ taskIds: ["t1", "t2", 3] });
    expect(await tools.download_video.execute!({ url: "https://youtu.be/a", quality: "720p", audio_only: true, download_subtitles: true }, toolOptions))
      .toEqual({ url: "https://youtu.be/a", taskIds: ["t1", "t2"] });
    await tools.download_video.execute!({ url: "https://youtu.be/b" }, toolOptions);
    await tools.run_post_process.execute!({ taskId: "t1", steps: [{ name: "extract_audio" }] }, toolOptions);
    await tools.get_post_process_status.execute!({ runId: "r1" }, toolOptions);
    await tools.get_post_process_status.execute!({ taskId: "t1" }, toolOptions);
    await tools.cancel_post_process.execute!({ runId: "r1" }, toolOptions);
    expect(sidecarRequest.mock.calls).toEqual([
      ["harness.listProcessors", {}],
      ["download.createTasks", { urls: ["https://youtu.be/a"], items: [{ url: "https://youtu.be/a" }], expand_playlists: false, login_mode: "auto", task_options: { quality: "720p", postprocessing: "mp3", download_subtitles: true } }],
      ["download.createTasks", { urls: ["https://youtu.be/b"], items: [{ url: "https://youtu.be/b" }], expand_playlists: false, login_mode: "auto" }],
      ["harness.run", { taskId: "t1", steps: [{ name: "extract_audio" }] }],
      ["harness.getRun", { runId: "r1" }],
      ["harness.listRuns", { taskId: "t1", limit: 5 }],
      ["harness.cancelRun", { runId: "r1" }],
    ]);
  });

  it("searches videos and normalizes the streamed result", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>().mockResolvedValue({ searchId: "server-side-id" });
    const seen: string[] = [];
    const waitForSearchResult = vi.fn(async (searchId: string) => {
      seen.push(searchId);
      return {
        ok: true,
        items: [
          { title: " 新论文速览 ", uploader: "Two Minute Papers", duration: "612", url: " https://youtu.be/a ", platform: "youtube" },
          { title: "", uploader: "x", duration: 3, url: "https://youtu.be/b", platform: "youtube" },
          { title: "第三条", uploader: "y", duration: 5, url: "https://youtu.be/c", platform: "youtube" },
        ],
      };
    });
    const tools = createAgentTools(sidecarRequest, { waitForSearchResult });
    const items = await tools.search_videos.execute!({ query: "@TwoMinutePapers new paper", maxResults: 2 }, toolOptions);
    expect(items).toEqual([
      { title: "新论文速览", uploader: "Two Minute Papers", duration: 612, url: "https://youtu.be/a", platform: "youtube" },
      { title: "第三条", uploader: "y", duration: 5, url: "https://youtu.be/c", platform: "youtube" },
    ]);
    expect(sidecarRequest).toHaveBeenCalledTimes(1);
    expect(sidecarRequest).toHaveBeenCalledWith("search.query", {
      query: "@TwoMinutePapers new paper", platform: "youtube", maxResults: 2, searchId: expect.any(String),
    });
    expect(seen).toEqual([expect.any(String)]);
    expect(seen[0]).toBe((sidecarRequest.mock.calls[0][1] as { searchId: string }).searchId);
    expect(seen[0].length).toBeGreaterThan(0);
  });

  it("reports search failures without leaking the backend error", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>().mockResolvedValue({ searchId: "s1" });
    const tools = createAgentTools(sidecarRequest, {
      waitForSearchResult: async () => ({ ok: false, error: "raw backend secret detail" }),
    });
    await expect(tools.search_videos.execute!({ query: "AI news today" }, toolOptions))
      .rejects.toThrow("搜索失败");
    await expect(tools.search_videos.execute!({ query: "AI news today" }, toolOptions))
      .rejects.not.toThrow("secret");
  });

  it("cancels the search when waiting times out", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>().mockResolvedValue({});
    const tools = createAgentTools(sidecarRequest, {
      waitForSearchResult: async () => { throw new Error("搜索超时"); },
    });
    await expect(tools.search_videos.execute!({ query: "@veritasium new video" }, toolOptions))
      .rejects.toThrow("搜索超时");
    expect(sidecarRequest.mock.calls.map(([method]) => method)).toEqual(["search.query", "search.cancel"]);
    const cancelledId = (sidecarRequest.mock.calls[1][1] as { searchId: string }).searchId;
    const queriedId = (sidecarRequest.mock.calls[0][1] as { searchId: string }).searchId;
    expect(cancelledId).toBe(queriedId);
  });

  it("cannot search without an event waiter", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>();
    const tools = createAgentTools(sidecarRequest);
    await expect(tools.search_videos.execute!({ query: "AI news today" }, toolOptions))
      .rejects.toThrow("搜索暂不可用");
    expect(sidecarRequest).not.toHaveBeenCalled();
  });

  it("resolves the search waiter only for the matching searchId and times out otherwise", async () => {
    const handlers = new Set<(event: { event: string; payload: Record<string, unknown> }) => void>();
    const wait = createSearchWaiter((handler) => {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    });
    const pending = wait("want-1", 5_000);
    for (const handler of [...handlers]) {
      handler({ event: "search.result", payload: { searchId: "other", ok: true, items: [] } });
      handler({ event: "task.updated", payload: { searchId: "want-1" } });
    }
    expect(handlers.size).toBe(1);
    for (const handler of [...handlers]) {
      handler({ event: "search.result", payload: { searchId: "want-1", ok: true, items: [{ title: "t" }] } });
    }
    await expect(pending).resolves.toEqual({ searchId: "want-1", ok: true, items: [{ title: "t" }] });
    expect(handlers.size).toBe(0);
    await expect(wait("never", 20)).rejects.toThrow("搜索超时");
  });

  it("manages tasks, reads history/settings, updates settings, and opens known outputs", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>(async (method) => {
      if (method === "settings.get") return { download_dir: "/dl", default_quality: "1080p", cookies_from_browser: "", secret_ignored: "x", cookiefile: "/secret/cookies.txt" };
      if (method === "app.getSnapshot") return { tasks: [{ id: "t1", title: "v", status: "completed", file_path: "/dl/v.mp4" }] };
      if (method === "harness.getRun") return { run_id: "r1", work_dir: "/dl/runs/r1" };
      return { ok: true };
    });
    const openPath = vi.fn(async () => undefined);
    const tools = createAgentTools(sidecarRequest, { openPath });

    await tools.manage_task.execute!({ action: "pause", taskId: "t1" }, toolOptions);
    await tools.manage_task.execute!({ action: "clear_finished" }, toolOptions);
    await expect(tools.manage_task.execute!({ action: "retry" }, toolOptions)).rejects.toThrow("taskId");
    await tools.list_history.execute!({ limit: 5, query: "AI" }, toolOptions);
    const settings = await tools.get_settings.execute!({}, toolOptions);
    expect(settings).toMatchObject({ download_dir: "/dl", default_quality: "1080p", cookies_from_browser: "" });
    expect(JSON.stringify(settings)).not.toContain("secret_ignored");
    expect(JSON.stringify(settings)).not.toContain("cookiefile");
    await tools.update_settings.execute!({ default_quality: "720p", harness_auto_run: true, cookies_from_browser: "chrome" }, toolOptions);
    await expect(tools.open_output.execute!({ taskId: "t1" }, toolOptions)).resolves.toEqual({ opened: "/dl/v.mp4", reveal: true });
    await expect(tools.open_output.execute!({ runId: "r1", reveal: false }, toolOptions)).resolves.toEqual({ opened: "/dl/runs/r1", reveal: false });
    expect(openPath.mock.calls).toEqual([["/dl/v.mp4", true], ["/dl/runs/r1", false]]);
    expect(sidecarRequest.mock.calls.map(([method]) => method)).toEqual([
      "download.pause",
      "download.clearFinished",
      "history.list",
      "settings.get",
      "settings.update",
      "app.getSnapshot",
      "harness.getRun",
    ]);
  });

  it("routes download-of-links requests without the model", () => {
    expect(routeChatTurn("https://youtu.be/a\n下载选项：画质 1080p，仅音频，字幕", true)).toEqual({
      kind: "direct-download",
      request: { urls: ["https://youtu.be/a"], options: { quality: "1080p", audio_only: true, download_subtitles: true } },
      extraUnconfiguredNote: false,
    });
    expect(routeChatTurn("帮我下载这个 https://youtu.be/a 要 720p", true)).toEqual({
      kind: "direct-download",
      request: { urls: ["https://youtu.be/a"], options: { quality: "720p" } },
      extraUnconfiguredNote: false,
    });
    expect(routeChatTurn("只要音频 https://youtu.be/a", true)).toEqual({
      kind: "direct-download",
      request: { urls: ["https://youtu.be/a"], options: { audio_only: true } },
      extraUnconfiguredNote: false,
    });
    expect(routeChatTurn("最高画质 播客 https://youtu.be/a 字幕", true)).toEqual({
      kind: "direct-download",
      request: { urls: ["https://youtu.be/a"], options: { quality: "best", audio_only: true, download_subtitles: true } },
      extraUnconfiguredNote: false,
    });
    expect(routeChatTurn("不要字幕 https://youtu.be/a", true)).toEqual({ kind: "model" });
    expect(routeChatTurn("不要字幕 https://youtu.be/a", false)).toEqual({
      kind: "direct-download",
      request: { urls: ["https://youtu.be/a"], options: {} },
      extraUnconfiguredNote: true,
    });
    expect(routeChatTurn("总结这个视频 https://youtu.be/a", true)).toEqual({ kind: "model" });
    expect(routeChatTurn("你好", false)).toEqual({ kind: "need-model" });
  });

  it("starts a Douyin link with the same auto login mode as the add flow", async () => {
    const sidecarRequest = completingSidecar();
    const body = await (await post(create(sidecarRequest), "https://www.douyin.com/video/7663374925163465990")).text();
    expect(sidecarRequest).toHaveBeenCalledWith("download.createTasks", {
      urls: ["https://www.douyin.com/video/7663374925163465990"],
      items: [{ url: "https://www.douyin.com/video/7663374925163465990" }],
      expand_playlists: false,
      login_mode: "auto",
    });
    expect(body).toContain("已下载完成 1 个链接");
  });

  it("returns playlist entries instead of creating every task", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>().mockResolvedValue({ parseId: "p1" });
    const tools = createAgentTools(sidecarRequest, {
      waitForParseResult: async () => ({
        ok: true,
        playlist: { title: "旅行合集" },
        entries: [
          { index: "1", title: "第一集", url: "https://youtu.be/one", available: "1" },
          { index: "2", title: "第二集", url: "https://youtu.be/two", available: "0" },
        ],
      }),
    });
    await expect(tools.download_video.execute!({ url: "https://www.youtube.com/playlist?list=PL1", quality: "720p", audio_only: true }, toolOptions)).resolves.toEqual({
      kind: "playlist",
      url: "https://www.youtube.com/playlist?list=PL1",
      title: "旅行合集",
      entries: [
        { index: 1, title: "第一集", url: "https://youtu.be/one", available: true },
        { index: 2, title: "第二集", url: "https://youtu.be/two", available: false },
      ],
      quality: "720p",
      audio_only: true,
    });
    expect(sidecarRequest).toHaveBeenCalledWith("download.parseUrls", { urls: ["https://www.youtube.com/playlist?list=PL1"], allow_playlist: true, login_mode: "auto" });
  });

  it("reads transcript text only from the run directory", async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "downany-run-"));
    const transcript = path.join(runDir, "speech.txt");
    fs.writeFileSync(transcript, "你好世界");
    const outside = path.join(os.tmpdir(), `downany-outside-${Date.now()}.txt`);
    fs.writeFileSync(outside, "secret");
    const sidecarRequest = vi.fn<SidecarRequest>().mockResolvedValue({
      work_dir: runDir,
      step_results: [{ produced: [{ kind: "transcript", path: transcript }] }],
    });
    const tools = createAgentTools(sidecarRequest);
    await expect(tools.read_post_process_text.execute!({ runId: "r1", kind: "transcript" }, toolOptions))
      .resolves.toMatchObject({ text: "你好世界", truncated: false, totalChars: 4 });
    sidecarRequest.mockResolvedValueOnce({
      work_dir: runDir,
      step_results: [{ produced: [{ kind: "transcript", path: outside }] }],
    });
    await expect(tools.read_post_process_text.execute!({ runId: "r1", kind: "transcript" }, toolOptions))
      .rejects.toThrow("还没有转写");
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  });

  it("appends the skill body to the system prompt", () => {
    expect(buildSystemPrompt("---\nname: video-download\n---\n\n频道优先。")).toContain("频道优先。");
    expect(buildSystemPrompt("---\nname: video-download\n---\n\n频道优先。")).not.toContain("name: video-download");
  });

  it("lists at most 30 recent tasks with only concise fields", () => {
    const tasks = Array.from({ length: 40 }, (_, i) => ({
      id: `t${i}`, title: `任务${i}`, status: "completed", platform: "youtube", file_path: `/v/${i}.mp4`,
      created_at: new Date(2026, 0, 1, 0, i).toISOString(), url: "https://secret.example/?token=x",
    }));
    const listed = summarizeTasks({ tasks });
    expect(listed).toHaveLength(30);
    expect(listed[0]).toEqual({ id: "t39", title: "任务39", status: "completed", platform: "youtube", file_path: "/v/39.mp4", error_code: "" });
    expect(JSON.stringify(listed)).not.toContain("token");
  });

  it("includes the failure code so the assistant can retry from chat", () => {
    expect(summarizeTasks({
      tasks: [{ id: "t1", title: "v", status: "failed", platform: "youtube", file_path: "", error_code: "need_login", created_at: "2026-01-01T00:00:00.000Z" }],
    })).toEqual([{ id: "t1", title: "v", status: "failed", platform: "youtube", file_path: "", error_code: "need_login" }]);
  });

  it("resolves a parse waiter for a result that arrived before wait started", async () => {
    const handlers = new Set<(event: { event: string; payload: Record<string, unknown> }) => void>();
    const wait = createParseWaiter((handler) => {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    });
    for (const handler of [...handlers]) {
      handler({ event: "download.parseResult", payload: { parseId: "early-1", ok: true, entries: [] } });
    }
    await expect(wait("early-1", 200)).resolves.toEqual({ parseId: "early-1", ok: true, entries: [] });
  });

  it("waits for a watched task even when it is outside the 30 most recent tasks", async () => {
    const older = { id: "old", title: "旧任务", status: "downloading", platform: "youtube", file_path: "", created_at: "2026-01-01T00:00:00.000Z" };
    const newer = Array.from({ length: 30 }, (_, i) => ({
      id: `n${i}`, title: `新${i}`, status: "completed", platform: "youtube", file_path: `/v/${i}.mp4`,
      created_at: new Date(2026, 1, 1, 0, i).toISOString(),
    }));
    const sidecarRequest = vi.fn<SidecarRequest>()
      .mockResolvedValueOnce({ tasks: [older, ...newer] })
      .mockResolvedValueOnce({ tasks: [{ ...older, status: "completed", file_path: "/dl/old.mp4" }, ...newer] });
    const tools = createAgentTools(sidecarRequest);
    await expect(tools.wait_for_downloads.execute!({ taskIds: ["old"], timeoutSec: 2 }, toolOptions)).resolves.toMatchObject({
      timedOut: false,
      tasks: [{ id: "old", status: "completed", file_path: "/dl/old.mp4" }],
    });
  });

  it("waits until watched downloads leave the active statuses", async () => {
    const sidecarRequest = vi.fn<SidecarRequest>()
      .mockResolvedValueOnce({
        tasks: [{ id: "t1", title: "v", status: "downloading", platform: "samplelib", file_path: "", created_at: "2026-01-01T00:00:00.000Z" }],
      })
      .mockResolvedValueOnce({
        tasks: [{ id: "t1", title: "v", status: "completed", platform: "samplelib", file_path: "/dl/v.mp4", created_at: "2026-01-01T00:00:00.000Z" }],
      });
    const tools = createAgentTools(sidecarRequest);
    await expect(tools.wait_for_downloads.execute!({ taskIds: ["t1"], timeoutSec: 2 }, toolOptions)).resolves.toEqual({
      timedOut: false,
      tasks: [{ id: "t1", title: "v", status: "completed", platform: "samplelib", file_path: "/dl/v.mp4", error_code: "" }],
    });
  });
});
