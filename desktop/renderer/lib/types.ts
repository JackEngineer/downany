import type { ConnectionState } from "../../electron/protocol";

export type { ConnectionState };
export type { TaskProgressPatch } from "../../electron/taskProgressRelay";

export type TaskLoginMode = "auto" | "inherit" | "none";

export type AppRoute = "new" | "queue" | "history" | "settings";

export type ListFilter = "all" | "active" | "completed" | "history";

export type SearchMode = "filter" | "network";

export interface NetSearchItem {
  url: string;
  title: string;
  duration: number;
  thumbnail_url: string;
  uploader: string;
  platform: string;
}

export interface NetSearchResultPayload {
  page?: number;
  hasMore?: boolean;
  searchId: string;
  ok: boolean;
  query?: string;
  items?: NetSearchItem[];
  error?: string;
}

export interface FormatOption {
  format_id: string;
  ext: string;
  height: number;
  fps: number;
  filesize: number;
  tbr: number;
  video_only: boolean;
}

export interface TaskSnapshot {
  login_mode?: TaskLoginMode;
  id: string;
  url: string;
  title: string;
  platform: string;
  thumbnail_url?: string;
  status: string;
  progress: number;
  downloaded_bytes: number;
  total_bytes: number;
  speed: string;
  eta: string;
  file_path: string;
  error_message: string;
  error_code?: string;
  completion_note?: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  quality?: string;
  format_id?: string | null;
  audio_only?: boolean;
  postprocessing?: string;
  priority?: number;
  queue_order?: number;
  group_id?: string;
  group_title?: string;
  playlist_index?: number;
}

export type TaskAction = "pause" | "resume" | "cancel" | "retry";

export interface TaskActionEntry {
  taskId: string;
  status: string | null;
  reason?: string;
}

export interface TaskActionReport {
  action: TaskAction;
  applied: TaskActionEntry[];
  deferred: TaskActionEntry[];
  skipped: TaskActionEntry[];
}

export interface GroupRemovalReport {
  removed: string[];
  fileDeleteFailures: { taskId: string; message: string }[];
}

export interface AppSettings {
  download_dir: string;
  concurrent_downloads: number;
  speed_limit: number;
  proxy_enabled: boolean;
  proxy_url: string;
  default_quality: string;
  download_subtitles: boolean;
  subtitle_langs?: string;
  embed_subs?: boolean;
  download_sections?: string;
  sponsorblock_remove?: string;
  theme_mode: "system" | "light" | "dark";
  auto_start_downloads?: boolean;
  clipboard_monitor?: boolean;
  postprocessing?: string;
  postprocess_script?: string;
  filename_template?: string;
  menu_bar_mode?: boolean;
  dock_progress?: boolean;
  cookies_from_browser?: string;
  embed_metadata?: boolean;
  concurrent_fragments?: number;
  telemetry_enabled?: boolean;
  harness_auto_run?: boolean;
  harness_steps?: HarnessStep[];
  [key: string]: unknown;
}

export interface HarnessStep {
  name: string;
  params?: Record<string, unknown>;
}

export interface HarnessProcessor {
  name: string;
  domain: string;
  description: string;
  params: Record<string, string>;
}

export type HarnessRunStatus = "pending" | "downloading" | "post_processing" | "completed" | "failed";

export interface HarnessArtifact {
  kind: string;
  path: string;
  producer: string;
  metadata: Record<string, unknown>;
}

export interface HarnessStepResult {
  step_name: string;
  domain: string;
  status: "pending" | "running" | "completed" | "skipped" | "failed";
  produced: HarnessArtifact[];
  message: string;
  error_code: string | null;
  duration_ms: number;
  idempotency_key: string;
}

export interface HarnessRun {
  run_id: string;
  task_id: string;
  status: HarnessRunStatus;
  active: boolean;
  work_dir: string;
  source_artifacts: HarnessArtifact[];
  step_results: HarnessStepResult[];
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface AppSnapshot {
  tasks: TaskSnapshot[];
  settings: AppSettings;
}

export interface ToastItem {
  id: string;
  kind: "success" | "info" | "warning" | "error";
  title: string;
  detail?: string;
  sticky?: boolean;
}

export interface ProtocolEvent {
  event: string;
  payload: Record<string, unknown>;
}

export interface HistoryItem {
  id: string;
  url: string;
  title: string;
  platform: string;
  status: string;
  file_path: string;
  file_size: number;
  error_message: string;
  created_at: string | null;
}

export interface PlaylistEntry {
  id?: string;
  title?: string;
  url: string;
  index?: number | string;
  thumbnail_url?: string;
  /** "0" / false 表示 flat 解析判定不可用（已下架等） */
  available?: boolean | string;
}

export interface PlaylistMeta {
  id?: string;
  title?: string;
  count?: number;
}

export interface ParseResultEvent {
  parseId: string;
  index: number;
  url: string;
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  entries?: PlaylistEntry[];
  playlist?: PlaylistMeta;
  info?: {
    title: string;
    duration: number;
    thumbnail_url: string;
    uploader: string;
    platform: string;
    file_size: number;
    formats?: FormatOption[];
  };
}
