import { useEffect, useState } from "react";

import { t, useLocale, type Locale } from "../../i18n";
import {
  harnessCancelRun,
  harnessGetRun,
  harnessListRuns,
  harnessRun,
  isHarnessRunFinished,
  onEvent,
  openPath,
} from "../../lib/api";
import type { HarnessRun, HarnessStepResult } from "../../lib/types";
import { useAppStore } from "../../store/appStore";
import { Icon } from "../ui/Icon";
import { harnessStepsForRun } from "./useTaskCommands";
import "../../styles/harness.css";

export const HARNESS_POLL_MS = 1500;

function runStatusLabel(run: HarnessRun, locale: Locale): string {
  if (isHarnessRunFinished(run) && run.status !== "completed" && run.status !== "failed") {
    return t("harness.status.interrupted", locale);
  }
  switch (run.status) {
    case "pending": return t("harness.status.pending", locale);
    case "downloading": return t("harness.status.downloading", locale);
    case "post_processing": return t("harness.status.post_processing", locale);
    case "completed": return t("harness.status.completed", locale);
    case "failed": return t("harness.status.failed", locale);
    default: {
      const unreachable: never = run.status;
      return unreachable;
    }
  }
}

function stepStatusLabel(status: HarnessStepResult["status"], locale: Locale): string {
  switch (status) {
    case "pending": return t("harness.step.pending", locale);
    case "running": return t("harness.step.running", locale);
    case "completed": return t("harness.step.completed", locale);
    case "skipped": return t("harness.step.skipped", locale);
    case "failed": return t("harness.step.failed", locale);
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
}

function stepLabel(name: string, locale: Locale): string {
  const key = `harness.processor.${name}`;
  const label = t(key, locale);
  return label === key ? name : label;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

export function HarnessRunPanel({ taskId }: { taskId: string }) {
  const locale = useLocale();
  const pushToast = useAppStore((state) => state.pushToast);
  const [run, setRun] = useState<HarnessRun | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setRun(null);
    void harnessListRuns({ taskId, limit: 1 })
      .then((runs) => { if (alive && runs[0]) setRun((current) => current ?? runs[0]); })
      .catch(() => undefined);
    const unsubscribe = onEvent((event) => {
      if (event.event !== "harness.updated" || event.payload.taskId !== taskId) return;
      const manifest = event.payload.manifest as HarnessRun | undefined;
      if (manifest && typeof manifest.run_id === "string") setRun(manifest);
    });
    return () => { alive = false; unsubscribe(); };
  }, [taskId]);

  const runId = run?.run_id;
  const finished = run ? isHarnessRunFinished(run) : true;
  useEffect(() => {
    if (!runId || finished) return;
    let alive = true;
    const timer = window.setInterval(() => {
      void harnessGetRun(runId)
        .then((next) => { if (alive) setRun(next); })
        .catch(() => undefined);
    }, HARNESS_POLL_MS);
    return () => { alive = false; window.clearInterval(timer); };
  }, [runId, finished]);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const steps = harnessStepsForRun(useAppStore.getState().settings?.harness_steps);
      const started = await harnessRun({ taskId, steps, ...(runId ? { runId } : {}) });
      setRun(await harnessGetRun(started.runId));
    } catch {
      pushToast({ kind: "error", title: t("harness.startFailed", locale) });
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!runId) return;
    try {
      await harnessCancelRun(runId);
    } catch {
      pushToast({ kind: "error", title: t("harness.cancelFailed", locale) });
    }
  };

  const openFolder = async () => {
    if (!run?.work_dir) return;
    try {
      const error = await openPath(run.work_dir);
      if (error) throw new Error("open failed");
    } catch {
      pushToast({ kind: "error", title: t("harness.openFailed", locale) });
    }
  };

  return <section className="output-section harness-panel" aria-label={t("harness.panelTitle", locale)} aria-live="polite">
    <div className="section-heading">
      <h2>{t("harness.panelTitle", locale)}</h2>
      <span className="output-note">{run ? runStatusLabel(run, locale) : t("harness.empty", locale)}</span>
    </div>
    {run && Boolean(run.step_results.length) && <ol className="harness-steps">
      {run.step_results.map((step, index) => <li key={`${step.step_name}-${index}`} className={`harness-step harness-step--${step.status}`}>
        <span className="harness-step__name">{stepLabel(step.step_name, locale)}</span>
        <span className="harness-step__status">{stepStatusLabel(step.status, locale)}</span>
        {Boolean(step.produced.length) && <span className="harness-step__files">{step.produced.map((artifact) => fileName(artifact.path)).join("、")}</span>}
      </li>)}
    </ol>}
    {run?.error && <p className="harness-error" role="status">{run.error}</p>}
    <div className="harness-actions">
      {finished
        ? <button className="secondary compact" disabled={busy} aria-busy={busy || undefined} onClick={() => void start()}><Icon name="retry" size={15} />{t(run ? "harness.rerun" : "action.runHarness", locale)}</button>
        : <button className="secondary compact" onClick={() => void cancel()}>{t("harness.cancel", locale)}</button>}
      {run?.work_dir && <button className="secondary compact" onClick={() => void openFolder()}><Icon name="folder" size={15} />{t("harness.openFolder", locale)}</button>}
    </div>
  </section>;
}
