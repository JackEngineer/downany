import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopApi } from "../electron/preload";
import { SettingsApp } from "./SettingsApp";
import { useAppStore } from "./store/appStore";
import { settingsFixture } from "./test/settingsFixture";

const processors = ["probe_media", "extract_audio", "clip_video", "summarize_content"].map((name) => ({
  name, domain: "media_ops", description: name, params: {},
}));
const settings = settingsFixture({ harness_steps: [{ name: "summarize_content" }] });
const request = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  request.mockReset().mockImplementation((method: string, payload: Record<string, unknown>) => {
    if (method === "settings.get") return Promise.resolve(settings);
    if (method === "harness.listProcessors") return Promise.resolve({ processors });
    if (method === "settings.update") return Promise.resolve(payload);
    return Promise.resolve({ status: "skipped" });
  });
  window.api = {
    platform: "darwin", request,
    getConnectionState: vi.fn().mockResolvedValue("connected"),
    onEvent: () => () => undefined,
    onState: () => () => undefined,
    onMigration: () => () => undefined,
    onSettingsFocus: () => () => undefined,
    setThemeSource: vi.fn().mockResolvedValue(undefined),
  } as unknown as DesktopApi;
  useAppStore.setState({
    settings,
    connection: "connected",
    toasts: [],
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function openOutputTab() {
  render(<SettingsApp />);
  await act(async () => { await Promise.resolve(); });
  fireEvent.click(screen.getByRole("button", { name: "格式与字幕" }));
  await act(async () => { await Promise.resolve(); });
}

function lastUpdate(): Record<string, unknown> {
  const calls = request.mock.calls.filter(([method]) => method === "settings.update");
  return calls.at(-1)?.[1] as Record<string, unknown>;
}

describe("download post-processing settings", () => {
  it("saves selected processors in the order the sidecar lists them", async () => {
    await openOutputTab();
    fireEvent.click(screen.getByRole("checkbox", { name: "读取媒体信息" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "提取音频" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(lastUpdate().harness_steps).toEqual([
      { name: "probe_media" }, { name: "extract_audio" }, { name: "summarize_content" },
    ]);

    fireEvent.click(screen.getByRole("checkbox", { name: "读取媒体信息" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "下载完成后自动处理" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(lastUpdate()).toMatchObject({
      harness_auto_run: true,
      harness_steps: [{ name: "extract_audio" }, { name: "summarize_content" }],
    });
  });
});
