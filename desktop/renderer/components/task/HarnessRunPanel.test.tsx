import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopApi } from "../../../electron/preload";
import type { HarnessRun } from "../../lib/types";
import { useAppStore } from "../../store/appStore";
import { settingsFixture } from "../../test/settingsFixture";
import { HARNESS_POLL_MS, HarnessRunPanel } from "./HarnessRunPanel";

function runFixture(overrides: Partial<HarnessRun> = {}): HarnessRun {
  return {
    run_id: "r1", task_id: "done", status: "post_processing", active: true, work_dir: "/tmp/runs/r1",
    source_artifacts: [], error: null, created_at: "", updated_at: "",
    step_results: [{
      step_name: "probe_media", domain: "media_ops", status: "running", produced: [],
      message: "", error_code: null, duration_ms: 0, idempotency_key: "k",
    }],
    ...overrides,
  };
}

const request = vi.fn();
const openPath = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  request.mockReset();
  openPath.mockReset().mockResolvedValue("");
  window.api = { request, openPath, onEvent: () => () => undefined } as unknown as DesktopApi;
  useAppStore.setState({ settings: settingsFixture(), toasts: [] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const getRunCalls = () => request.mock.calls.filter(([method]) => method === "harness.getRun").length;

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe("task post-processing panel", () => {
  it("polls an active run and stops once it reaches a terminal state", async () => {
    const completed = runFixture({
      status: "completed", active: false,
      step_results: [{ ...runFixture().step_results[0], status: "completed",
        produced: [{ kind: "manifest", path: "/tmp/runs/r1/probe.json", producer: "probe_media", metadata: {} }] }],
    });
    request.mockImplementation((method: string) => {
      if (method === "harness.listRuns") return Promise.resolve({ runs: [runFixture()] });
      if (method === "harness.getRun") return Promise.resolve(getRunCalls() === 1 ? runFixture() : completed);
      return Promise.resolve({});
    });
    render(<HarnessRunPanel taskId="done" />);
    await tick(0);
    expect(screen.getByText("正在处理")).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith("harness.listRuns", { taskId: "done", limit: 1 });

    await tick(HARNESS_POLL_MS);
    expect(getRunCalls()).toBe(1);
    await tick(HARNESS_POLL_MS);
    expect(getRunCalls()).toBe(2);
    expect(screen.getByText("处理完成")).toBeInTheDocument();
    expect(screen.getByText("probe.json")).toBeInTheDocument();

    await tick(HARNESS_POLL_MS * 3);
    expect(getRunCalls()).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: "打开结果文件夹" }));
    await tick(0);
    expect(openPath).toHaveBeenCalledWith("/tmp/runs/r1");
  });

  it("stops polling on unmount and cancels a running run", async () => {
    request.mockImplementation((method: string) => {
      if (method === "harness.listRuns") return Promise.resolve({ runs: [runFixture()] });
      if (method === "harness.cancelRun") return Promise.resolve({ cancelled: true });
      return Promise.resolve(runFixture());
    });
    const view = render(<HarnessRunPanel taskId="done" />);
    await tick(0);
    fireEvent.click(screen.getByRole("button", { name: "停止处理" }));
    await tick(0);
    expect(request).toHaveBeenCalledWith("harness.cancelRun", { runId: "r1" });
    view.unmount();
    const before = getRunCalls();
    await tick(HARNESS_POLL_MS * 3);
    expect(getRunCalls()).toBe(before);
  });

  it("reruns with the same run id for idempotent reuse", async () => {
    request.mockImplementation((method: string) => {
      if (method === "harness.listRuns") return Promise.resolve({ runs: [runFixture({ status: "failed", active: false, error: "CANCELLED: 用户取消" })] });
      if (method === "harness.run") return Promise.resolve({ runId: "r1", status: "pending" });
      return Promise.resolve(runFixture({ status: "completed", active: false }));
    });
    render(<HarnessRunPanel taskId="done" />);
    await tick(0);
    expect(screen.getByText("处理失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新运行" }));
    await tick(0);
    expect(request).toHaveBeenCalledWith("harness.run", expect.objectContaining({ taskId: "done", runId: "r1" }));
  });
});
