import type { CSSProperties } from "react";
import type { TaskSnapshot } from "./types";
import { platformLabel } from "./format";
import { presentTask } from "../components/task/taskPresentation";
export function sourceName(task: Pick<TaskSnapshot, "platform" | "url">): string {
  try { const u = new URL(task.url); if (u.protocol === "file:") return "本地文件"; if (!["https:", "http:"].includes(u.protocol)) return "来源待确认"; return ["unknown", "", "generic"].includes(task.platform.toLowerCase()) ? u.hostname : platformLabel(task.platform); } catch { return "来源待确认"; }
}
export function thumbnail(value?: string): string | undefined { return value && /^(https:\/\/|downany-thumb:\/\/)/.test(value) ? value : undefined; }
export function coverArt(task: Pick<TaskSnapshot, "id" | "title" | "platform" | "url">): { style: CSSProperties; initial: string } {
  let hash = 0;
  for (const char of task.id || task.url) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const initial = Array.from((task.title || sourceName(task)).trim())[0] || "D";
  return { style: { "--art-hue": hash % 360 } as CSSProperties, initial: initial.toUpperCase() };
}
export function taskState(task: TaskSnapshot): string { return task.status === "downloading" && task.progress >= 100 ? "正在处理与校验" : presentTask(task).label; }
