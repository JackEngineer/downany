import { useCallback, useMemo, useRef } from "react";

import { t } from "../../i18n";
import {
  harnessRun,
  openExtractWindow,
  openPath,
  openSettings as openSettingsWindow,
  request,
} from "../../lib/api";
import { refreshQueueAfterChange } from "../../lib/refreshQueue";
import type { HarnessStep, TaskSnapshot } from "../../lib/types";
import { useAppStore } from "../../store/appStore";

export interface TaskCommands {
  run: (
    method:
      | "download.pause"
      | "download.resume"
      | "download.cancel"
      | "download.retry"
      | "download.remove",
  ) => Promise<void>;
  update: (patch: Record<string, unknown>) => Promise<void>;
  open: () => Promise<void>;
  reveal: () => Promise<void>;
  recognizePage: () => Promise<void>;
  retryWithoutLogin?: () => Promise<void>;
  retryEmbeddedDouyin?: () => Promise<void>;
  openSettings: (focus?: SettingsFocus) => Promise<void>;
  exportDiagnostics: () => Promise<void>;
  openAppDownload: () => Promise<void>;
  runHarnessPostProcess: () => Promise<void>;
}

export const DEFAULT_HARNESS_STEPS: readonly HarnessStep[] = [
  { name: "probe_media" },
  { name: "extract_audio" },
  { name: "summarize_content" },
  { name: "organize_output" },
];

export function harnessStepsForRun(configured: HarnessStep[] | undefined): HarnessStep[] {
  return configured?.length ? configured : [...DEFAULT_HARNESS_STEPS];
}

export type SettingsFocus = "cookies" | "network" | "downloadTool" | "download";

export function useTaskCommands(task: TaskSnapshot): TaskCommands {
  const pushToast = useAppStore((state) => state.pushToast);
  const noLoginRetryPending = useRef(false);

  const run = useCallback<TaskCommands["run"]>(
    async (method) => {
      try {
        const reply = await request<{ ok?: boolean } | undefined>(method, { taskId: task.id });
        if (method === "download.remove" && reply?.ok === false) {
          pushToast({ kind: "error", title: t("error.action"), detail: t("error.removeTaskRetry") });
          return;
        }
        await refreshQueueAfterChange();
      } catch {
        pushToast({ kind: "error", title: t("error.action"), detail: t("error.actionRetry") });
      }
    },
    [pushToast, task.id],
  );

  const update = useCallback<TaskCommands["update"]>(
    async (patch) => {
      try {
        await request("download.updateTask", { taskId: task.id, ...patch });
        await refreshQueueAfterChange();
      } catch {
        pushToast({ kind: "error", title: t("error.updateTask"), detail: t("error.updateTaskRetry") });
      }
    },
    [pushToast, task.id],
  );

  const exportDiagnostics = useCallback(async () => {
    try {
      const result = await request<{ ok: boolean; path: string }>(
        "app.exportDiagnostics",
        {},
      );
      if (!result.ok || !result.path) throw new Error("diagnostics unavailable");
      pushToast({ kind: "success", title: t("diagnostics.success") });
      await window.api.showItemInFolder(result.path).catch(() => {
        pushToast({ kind: "info", title: t("diagnostics.revealFailed") });
      });
    } catch {
      pushToast({
        kind: "error",
        title: t("diagnostics.failed"),
      });
    }
  }, [pushToast]);

  const openAppDownload = useCallback(async () => {
    try {
      const info = await window.api.checkAppUpdate();
      if (!info.downloadUrl) throw new Error("download unavailable");
      await window.api.openExternal(info.downloadUrl);
    } catch {
      pushToast({
        kind: "error",
        title: t("update.openFailed"),
      });
    }
  }, [pushToast]);

  const runHarnessPostProcess = useCallback(async () => {
    try {
      const steps = harnessStepsForRun(useAppStore.getState().settings?.harness_steps);
      await harnessRun({ taskId: task.id, steps });
      pushToast({ kind: "info", title: t("harness.started") });
    } catch {
      pushToast({ kind: "error", title: t("harness.startFailed") });
    }
  }, [pushToast, task.id]);

  const safeOpen = useCallback(async (action: () => Promise<unknown>, titleKey: string) => {
    try {
      await action();
    } catch {
      pushToast({ kind: "error", title: t(titleKey) });
    }
  }, [pushToast]);

  return useMemo(
    () => ({
      run,
      retryWithoutLogin: async () => {
        if (noLoginRetryPending.current) return;
        noLoginRetryPending.current = true;
        try {
          await request("download.retry", { taskId: task.id, login_mode: "none" });
          await refreshQueueAfterChange();
        } catch {
          pushToast({ kind: "error", title: t("error.action"), detail: t("error.actionRetry") });
        } finally { noLoginRetryPending.current = false; }
      },
      update,
      open: () => safeOpen(async () => {
        if (task.file_path) {
          const error = await openPath(task.file_path);
          if (error) throw new Error("open failed");
        }
      }, "error.openFile"),
      reveal: () => safeOpen(async () => {
        if (task.file_path) {
          await window.api.showItemInFolder(task.file_path);
        }
      }, "error.openFolder"),
      retryEmbeddedDouyin: async () => {
        try {
          const result = await window.api.retryEmbeddedDouyin(task.id);
          if (!result.ok) {
            const key = result.code === "playback_required" ? "embeddedRetry.playbackRequired" : result.code === "session_required" ? "embeddedRetry.sessionRequired" : result.code === "rejected" ? "embeddedRetry.rejected" : result.code === "busy" ? "embeddedRetry.busy" : "embeddedRetry.unavailable";
            pushToast({ kind: result.code === "playback_required" ? "info" : "error", title: t(result.code === "playback_required" ? "recovery.embeddedRetry" : "embeddedRetry.failed"), detail: t(key) });
            return;
          }
          await refreshQueueAfterChange();
        } catch { pushToast({ kind: "error", title: t("embeddedRetry.failed"), detail: t("embeddedRetry.unavailable") }); }
      },
      recognizePage: () => safeOpen(() => openExtractWindow(task.url), "add.recognizeFailed"),
      openSettings: (focus) =>
        safeOpen(() => openSettingsWindow(focus), "settings.openFailed"),
      exportDiagnostics,
      openAppDownload,
      runHarnessPostProcess,
    }),
    [exportDiagnostics, openAppDownload, pushToast, run, runHarnessPostProcess, safeOpen, task.id, task.file_path, task.url, update],
  );
}
