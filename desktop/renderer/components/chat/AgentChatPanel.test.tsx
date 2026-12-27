import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopApi } from "../../../electron/preload";
import { setLocale } from "../../i18n";
import { useAppStore } from "../../store/appStore";
import { taskFixture } from "../../test/taskFixture";
import { AgentChatPanel } from "./AgentChatPanel";

const getConfig = vi.fn(), saveConfig = vi.fn(), getEndpoint = vi.fn(), fetchMock = vi.fn(), showItemInFolder = vi.fn(), request = vi.fn();

function sse(chunks: unknown[]): Response {
  const body = [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"].join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
}

beforeEach(() => {
  localStorage.clear();
  setLocale("zh-CN");
  getConfig.mockReset().mockResolvedValue({ baseUrl: "https://api.example.com/v1", model: "gpt-test", hasApiKey: true });
  saveConfig.mockReset().mockImplementation(async (input) => ({ baseUrl: input.baseUrl, model: input.model, hasApiKey: true }));
  getEndpoint.mockReset().mockResolvedValue({ url: "http://127.0.0.1:43210/api/chat", token: "a".repeat(64) });
  fetchMock.mockReset();
  showItemInFolder.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", fetchMock);
  request.mockReset().mockResolvedValue({ taskIds: ["t9"] });
  window.api = { chat: { getConfig, saveConfig, getEndpoint }, showItemInFolder, request } as unknown as DesktopApi;
  useAppStore.setState({ tasks: [], pendingAgentMessage: null, toasts: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AgentChatPanel", () => {
  it("shows the model and three quick prompts before the first message", async () => {
    render(<AgentChatPanel />);
    expect(await screen.findByText("gpt-test")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "今天想下载点什么？" })).toBeInTheDocument();
    for (const prompt of ["查看可用的后处理能力", "查看最近的下载任务", "帮我整理最近完成的视频"]) {
      expect(screen.getByRole("button", { name: prompt })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("explains that links still download when no model is configured", async () => {
    getConfig.mockResolvedValue({ baseUrl: "", model: "", hasApiKey: false });
    render(<AgentChatPanel />);
    expect(await screen.findByText(/未配置模型时只处理视频链接/)).toBeInTheDocument();
    expect(screen.getByText(/粘贴视频链接就开始下载/)).toBeInTheDocument();
    expect(screen.getByText("未配置模型")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "给助手发消息" })).toHaveAttribute("placeholder", expect.stringContaining("粘贴链接"));
    expect(screen.getByRole("textbox", { name: "给助手发消息" })).toHaveFocus();
  });

  it("sends a message handed over from elsewhere once, without touching the draft", async () => {
    fetchMock.mockImplementation(async () => sse([{ type: "start" }, { type: "finish" }]));
    render(<AgentChatPanel />);
    fireEvent.change(await screen.findByRole("textbox", { name: "给助手发消息" }), { target: { value: "草稿" } });
    act(() => useAppStore.getState().sendToAgent("https://youtu.be/a"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.messages.at(-1).parts[0]).toEqual({ type: "text", text: "https://youtu.be/a" });
    expect(useAppStore.getState().pendingAgentMessage).toBeNull();
    expect(screen.getByRole("textbox", { name: "给助手发消息" })).toHaveValue("草稿");
  });

  it("lets the user pick playlist items before any download starts", async () => {
    fetchMock.mockResolvedValue(sse([
      { type: "start" },
      { type: "start-step" },
      { type: "tool-input-available", toolCallId: "c1", toolName: "download_video", input: { url: "https://www.youtube.com/playlist?list=PL1" } },
      { type: "tool-output-available", toolCallId: "c1", output: { kind: "playlist", url: "https://www.youtube.com/playlist?list=PL1", title: "旅行合集", entries: [
        { index: 1, title: "第一集", url: "https://youtu.be/one", available: true },
        { index: 2, title: "第二集", url: "https://youtu.be/two", available: true },
      ] } },
      { type: "finish-step" },
      { type: "finish" },
    ]));
    render(<AgentChatPanel />);
    fireEvent.change(await screen.findByRole("textbox", { name: "给助手发消息" }), { target: { value: "https://www.youtube.com/playlist?list=PL1" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("旅行合集")).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: /第二集/ }));
    fireEvent.click(screen.getByRole("button", { name: "下载所选" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("download.createTasks", expect.objectContaining({
      urls: ["https://youtu.be/one"],
      expand_playlists: false,
      login_mode: "auto",
    })));
  });

  it("keeps download options when starting selected playlist items", async () => {
    fetchMock.mockResolvedValue(sse([
      { type: "start" },
      { type: "start-step" },
      { type: "tool-input-available", toolCallId: "c1", toolName: "download_video", input: { url: "https://www.youtube.com/playlist?list=PL1", quality: "720p" } },
      { type: "tool-output-available", toolCallId: "c1", output: { kind: "playlist", url: "https://www.youtube.com/playlist?list=PL1", title: "旅行合集", quality: "720p", audio_only: true, entries: [
        { index: 1, title: "第一集", url: "https://youtu.be/one", available: true },
      ] } },
      { type: "finish-step" },
      { type: "finish" },
    ]));
    render(<AgentChatPanel />);
    fireEvent.change(await screen.findByRole("textbox", { name: "给助手发消息" }), { target: { value: "720p 只要音频 https://www.youtube.com/playlist?list=PL1" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("旅行合集")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下载所选" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("download.createTasks", expect.objectContaining({
      urls: ["https://youtu.be/one"],
      expand_playlists: false,
      login_mode: "auto",
      task_options: { quality: "720p", postprocessing: "mp3" },
    })));
  });

  it("shows live status for tasks started by the download tool", async () => {
    useAppStore.setState({ tasks: [taskFixture({ id: "t1", title: "旅行视频", status: "downloading", progress: 42.7 })] });
    fetchMock.mockResolvedValue(sse([
      { type: "start" },
      { type: "start-step" },
      { type: "tool-input-available", toolCallId: "c1", toolName: "download_video", input: { url: "https://youtu.be/a" } },
      { type: "tool-output-available", toolCallId: "c1", output: { url: "https://youtu.be/a", taskIds: ["t1"] } },
      { type: "finish-step" },
      { type: "finish" },
    ]));
    render(<AgentChatPanel />);
    fireEvent.change(await screen.findByRole("textbox", { name: "给助手发消息" }), { target: { value: "https://youtu.be/a" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    const card = await waitFor(() => {
      const element = document.querySelector('[data-tool="download_video"] [data-task="t1"]') as HTMLElement;
      expect(element).toBeInTheDocument();
      return element;
    });
    expect(document.querySelector('[data-tool="download_video"]')).toHaveTextContent("已加入下载");
    expect(card).toHaveTextContent("旅行视频");
    expect(card).toHaveTextContent("下载中 42%");
    expect(within(card).queryByRole("button", { name: "在文件夹中显示" })).not.toBeInTheDocument();

    act(() => useAppStore.setState({ tasks: [taskFixture({ id: "t1", title: "旅行视频", status: "completed", progress: 100, file_path: "/safe/trip.mp4" })] }));
    expect(document.querySelector('[data-tool="download_video"]')).toHaveTextContent("下载完成");
    expect(card).toHaveTextContent("已完成");
    fireEvent.click(within(card).getByRole("button", { name: "在文件夹中显示" }));
    expect(showItemInFolder).toHaveBeenCalledWith("/safe/trip.mp4");
  });

  it("saves model settings through the desktop bridge without echoing the key", async () => {
    render(<AgentChatPanel />);
    await screen.findByText("gpt-test");
    fireEvent.click(screen.getByRole("button", { name: "模型配置" }));
    const form = within(screen.getByRole("form", { name: "模型服务" }));
    expect(form.getByLabelText("API Key")).toHaveAttribute("placeholder", "已保存");
    fireEvent.click(form.getByRole("button", { name: "DeepSeek" }));
    expect(form.getByLabelText("服务地址")).toHaveValue("https://api.deepseek.com/v1");
    fireEvent.change(form.getByLabelText("模型名称"), { target: { value: "deepseek-chat" } });
    fireEvent.click(form.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledWith({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" }));
    expect(await form.findByRole("status")).toHaveTextContent("模型配置已保存");
    expect(screen.getByText("deepseek-chat")).toBeInTheDocument();

    fireEvent.change(form.getByLabelText("API Key"), { target: { value: "sk-new" } });
    fireEvent.click(form.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(saveConfig).toHaveBeenLastCalledWith({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKey: "sk-new" }));
    await waitFor(() => expect(form.getByLabelText("API Key")).toHaveValue(""));
  });

  it("shows a readable error when saving fails", async () => {
    saveConfig.mockRejectedValue(new Error("Error invoking remote method 'chat:saveConfig': Error: 请填写模型名称"));
    render(<AgentChatPanel />);
    await screen.findByText("gpt-test");
    fireEvent.click(screen.getByRole("button", { name: "模型配置" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法保存模型配置：请填写模型名称");
  });

  it("sends a quick prompt with the bearer token and renders messages and tool cards", async () => {
    fetchMock.mockResolvedValue(sse([
      { type: "start", messageId: "m1" },
      { type: "start-step" },
      { type: "tool-input-available", toolCallId: "c1", toolName: "list_tasks", input: {}, dynamic: true },
      { type: "tool-output-available", toolCallId: "c1", output: [{ id: "t1", title: "旅行视频", status: "completed" }], dynamic: true },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-start", id: "x" },
      { type: "text-delta", id: "x", delta: "最近完成了 1 个视频。" },
      { type: "text-end", id: "x" },
      { type: "finish-step" },
      { type: "finish" },
    ]));
    render(<AgentChatPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "查看最近的下载任务" }));
    expect(await screen.findByText("最近完成了 1 个视频。")).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:43210/api/chat");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${"a".repeat(64)}`);
    expect(JSON.parse(String(init.body)).messages[0].parts[0]).toEqual({ type: "text", text: "查看最近的下载任务" });
    expect(within(screen.getByRole("article", { name: "你" })).getByText("查看最近的下载任务")).toBeInTheDocument();
    const card = document.querySelector('[data-tool="list_tasks"]') as HTMLElement;
    expect(card).toHaveTextContent("查看下载任务");
    expect(card).toHaveTextContent("已完成");
    expect(card).toHaveTextContent("旅行视频");

    fireEvent.click(screen.getByRole("button", { name: "新对话" }));
    expect(screen.getByRole("heading", { name: "今天想下载点什么？" })).toBeInTheDocument();
  });

  it("shows the service error inline when the request is rejected", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "请先在“模型配置”中填写服务地址和模型名称" }), { status: 400 }));
    render(<AgentChatPanel />);
    fireEvent.change(await screen.findByRole("textbox", { name: "给助手发消息" }), { target: { value: "你好" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "给助手发消息" }), { key: "Enter" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("助手暂时无法回复");
    expect(alert).toHaveTextContent("请先在“模型配置”中填写服务地址和模型名称");
  });
});
