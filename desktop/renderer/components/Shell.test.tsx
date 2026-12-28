import "@testing-library/jest-dom/vitest";

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppRoute, DesktopApi, ExternalEnqueuePayload } from "../../electron/preload";
import type { AppSnapshot } from "../lib/types";
import { useAppStore } from "../store/appStore";
import { deferred } from "../test/deferred";
import { settingsFixture } from "../test/settingsFixture";
import { taskFixture } from "../test/taskFixture";
import { Shell } from "./Shell";

afterEach(cleanup);

let navigate: ((route: AppRoute) => void) | undefined;
let enqueue: ((payload: ExternalEnqueuePayload) => void) | undefined;

beforeEach(() => {
  navigate = undefined;
  enqueue = undefined;
  localStorage.clear();
  useAppStore.setState({
    connection: "connected",
    filter: "all",
    searchMode: "network",
    searchQuery: "AI",
    netSearchId: "s-1",
    netSearching: false,
    netResults: [],
    netError: "",
    settings: null,
    tasks: [],
    toasts: [],
    pendingAddUrls: null,
    pendingAgentMessage: null,
  });
  window.api = ({
    platform: "darwin",
    media: { inspect: vi.fn().mockResolvedValue({taskId:"task-1",files:[],duration:0,width:0,height:0,video:"",audio:"",error:"not_ready"}), jobs: vi.fn().mockResolvedValue([]), export: vi.fn(), cancel: vi.fn(), open: vi.fn() },
    request: vi.fn().mockResolvedValue({}),
    setThemeSource: vi.fn().mockResolvedValue(undefined),
    openSettings: vi.fn().mockResolvedValue(undefined),
    readClipboardText: vi.fn().mockResolvedValue(""),
    onNavigate: vi.fn((handler: (route: AppRoute) => void) => {
      navigate = handler;
      return () => undefined;
    }),
    onHighlightTask: vi.fn(() => () => undefined),
    onAgentInbound: vi.fn(() => () => undefined),
    onExternalEnqueue: vi.fn((handler: (payload: ExternalEnqueuePayload) => void) => {
      enqueue = handler;
      return () => undefined;
    }),
    onEvent: vi.fn(() => () => undefined),
    chat: {
      getConfig: vi.fn().mockResolvedValue({ baseUrl: "", model: "", hasApiKey: false }),
      saveConfig: vi.fn(),
      getEndpoint: vi.fn().mockResolvedValue({ url: "http://127.0.0.1:43210/api/chat", token: "a".repeat(64) }),
      takeInbound: vi.fn().mockResolvedValue([]),
    },
  } satisfies Partial<DesktopApi>) as unknown as DesktopApi;
});

describe("Shell network search workspace", () => {
  it("uses one detail scroll region while keeping task navigation", () => {
    render(<Shell />);

    const main = screen.getByRole("main");
    expect(within(main).getByRole("region", { name: "网络搜索结果" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "任务筛选" })).not.toBeInTheDocument();
    expect(main).toHaveClass("detail");
  });

  it("returns to the task workspace for native queue navigation", () => {
    render(<Shell />);

    act(() => navigate?.("queue"));

    expect(useAppStore.getState().searchMode).toBe("filter");
    expect(screen.getByRole("navigation", { name: "任务筛选" })).toBeInTheDocument();
  });

  it("keeps a completed task when browser enqueue refresh returns an older snapshot", async () => {
    const reply = deferred<AppSnapshot>();
    vi.mocked(window.api.request).mockReturnValue(reply.promise);
    render(<Shell />);
    act(() => enqueue?.({ count: 1, urls: ["https://example.com/video.mp4"] }));
    const done = taskFixture({ status: "completed", progress: 100 });
    act(() => useAppStore.getState().applyEvent({ event: "task.completed", payload: { task: done } }));
    await act(async () => { reply.resolve({ tasks: [taskFixture()], settings: settingsFixture() }); });
    expect(useAppStore.getState().tasks).toEqual([done]);
  });

  it("handles browser refresh failure without claiming enqueue failed", async () => {
    vi.mocked(window.api.request).mockRejectedValue(new Error("private snapshot error"));
    render(<Shell />);
    await act(async () => enqueue?.({ count: 1, urls: ["https://example.com/video.mp4"] }));
    expect(useAppStore.getState().toasts.map(({ kind }) => kind)).toEqual(["success", "info"]);
  });

  it("sends a globally pasted link to the assistant instead of the download dialog", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      'data: {"type":"start"}\n\ndata: {"type":"finish"}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(window.api.readClipboardText).mockResolvedValue("https://youtu.be/a");
    render(<Shell />);
    act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, bubbles: true })); });
    expect(await screen.findByRole("region", { name: "下载助手" })).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.messages[0].parts[0]).toEqual({ type: "text", text: "https://youtu.be/a" });
    expect(useAppStore.getState().pendingAddUrls).toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("routes a dropped link to the assistant", async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", fetchMock);
    render(<Shell />);
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { getData: (type: string) => type === "text/plain" ? "https://youtu.be/b" : "" } });
    act(() => { window.dispatchEvent(drop); });
    expect(useAppStore.getState().pendingAddUrls).toBeNull();
    expect(screen.getByRole("region", { name: "下载助手" })).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    vi.unstubAllGlobals();
  });

  it("does not expose the raw browser enqueue error", () => {
    render(<Shell />);
    act(() => enqueue?.({ count: 0, urls: [], error: "Cookie: fake-secret" }));
    expect(useAppStore.getState().toasts.map(({ kind }) => kind)).toEqual(["error"]);
    expect(JSON.stringify(useAppStore.getState().toasts)).not.toContain("fake-secret");
  });
});
