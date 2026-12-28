import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useChat } from "@ai-sdk/react";
import {
  DefaultChatTransport,
  getToolName,
  isToolUIPart,
  type DynamicToolUIPart,
  type ToolUIPart,
  type UIMessage,
} from "ai";

import type { AgentChatConfig, AgentChatEndpoint } from "../../../electron/agentChatTypes";
import { t, useLocale, type Locale } from "../../i18n";
import { refreshQueueAfterChange } from "../../lib/refreshQueue";
import type { TaskSnapshot } from "../../lib/types";
import { useAppStore } from "../../store/appStore";
import { presentTask } from "../task/taskPresentation";
import { BrandMark } from "../ui/BrandMark";
import { Icon, type IconName } from "../ui/Icon";
import "../../styles/chat.css";

const PRESETS = [
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5" },
] as const;
const QUICK_PROMPTS: ReadonlyArray<{ key: string; icon: IconName }> = [
  { key: "chat.prompt.tasks", icon: "download" },
  { key: "chat.prompt.processors", icon: "capture" },
  { key: "chat.prompt.organize", icon: "folder" },
];
const COMPOSER_MAX_HEIGHT = 200;
const MAX_RESULT_CHARS = 600;

type ToolPart = ToolUIPart | DynamicToolUIPart;
type ToolTone = "running" | "waiting" | "done" | "failed" | "denied";

function ipcMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

function requestErrorMessage(error: Error): string {
  try {
    const parsed = JSON.parse(error.message) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error) return parsed.error;
  } catch {
    // Streamed errors arrive as plain text.
  }
  return ipcMessage(error);
}

function toolTone(part: ToolPart): ToolTone {
  switch (part.state) {
    case "input-streaming":
    case "input-available":
      return "running";
    case "approval-requested":
    case "approval-responded":
      return "waiting";
    case "output-available":
      return "done";
    case "output-error":
      return "failed";
    case "output-denied":
      return "denied";
    default: {
      const exhaustive: never = part;
      return exhaustive;
    }
  }
}

function compactResult(part: ToolPart): string {
  if (part.state === "output-error") return part.errorText;
  if (part.state !== "output-available") return "";
  const value = typeof part.output === "string" ? part.output : JSON.stringify(part.output);
  if (!value) return "";
  return value.length > MAX_RESULT_CHARS ? `${value.slice(0, MAX_RESULT_CHARS)}…` : value;
}

function downloadOutput(part: ToolPart): { url: string; taskIds: string[] } | null {
  if (getToolName(part) !== "download_video" || part.state !== "output-available") return null;
  const output = part.output as { url?: unknown; taskIds?: unknown } | null;
  if (!Array.isArray(output?.taskIds)) return null;
  const taskIds = output.taskIds.filter((id): id is string => typeof id === "string" && id !== "");
  return taskIds.length ? { url: typeof output.url === "string" ? output.url : "", taskIds } : null;
}

type PlaylistEntry = { index: number; title: string; url: string; available: boolean };

type PlaylistChoice = {
  title: string;
  entries: PlaylistEntry[];
  quality?: string;
  audio_only?: boolean;
  download_subtitles?: boolean;
};

function playlistOutput(part: ToolPart): PlaylistChoice | null {
  if (getToolName(part) !== "download_video" || part.state !== "output-available") return null;
  const output = part.output as {
    kind?: unknown;
    title?: unknown;
    entries?: unknown;
    quality?: unknown;
    audio_only?: unknown;
    download_subtitles?: unknown;
  } | null;
  if (output?.kind !== "playlist" || !Array.isArray(output.entries)) return null;
  const entries = output.entries.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const entry = item as { index?: unknown; title?: unknown; url?: unknown; available?: unknown };
    if (typeof entry.url !== "string" || !entry.url) return [];
    return [{
      index: typeof entry.index === "number" ? entry.index : index + 1,
      title: typeof entry.title === "string" && entry.title ? entry.title : entry.url,
      url: entry.url,
      available: entry.available !== false,
    }];
  });
  if (!entries.length) return null;
  return {
    title: typeof output.title === "string" ? output.title : "",
    entries,
    ...(typeof output.quality === "string" && output.quality ? { quality: output.quality } : {}),
    ...(output.audio_only === true ? { audio_only: true } : {}),
    ...(output.download_subtitles === true ? { download_subtitles: true } : {}),
  };
}

function playlistTaskOptions(choice: PlaylistChoice): Record<string, unknown> | undefined {
  const options: Record<string, unknown> = {};
  if (choice.quality) options.quality = choice.quality;
  if (choice.audio_only) options.postprocessing = "mp3";
  if (choice.download_subtitles) options.download_subtitles = true;
  return Object.keys(options).length ? options : undefined;
}

function PlaylistPicker({ choice, locale }: { choice: PlaylistChoice; locale: Locale }) {
  const { title, entries } = choice;
  const [selected, setSelected] = useState(() => new Set(entries.filter((entry) => entry.available).map((entry) => entry.url)));
  const [taskIds, setTaskIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const toggle = (url: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      return next;
    });
  };
  const download = async () => {
    const chosen = entries.filter((entry) => selected.has(entry.url) && entry.available);
    if (!chosen.length || busy) return;
    setBusy(true);
    try {
      const groupId = `g-${Date.now()}`;
      const taskOptions = playlistTaskOptions(choice);
      const created = await window.api.request("download.createTasks", {
        urls: chosen.map((entry) => entry.url),
        expand_playlists: false,
        login_mode: "auto",
        items: chosen.map((entry) => ({
          url: entry.url,
          title: entry.title,
          group_id: groupId,
          group_title: title,
          playlist_index: entry.index,
        })),
        ...(taskOptions ? { task_options: taskOptions } : {}),
      }) as { taskIds?: unknown };
      const ids = Array.isArray(created?.taskIds) ? created.taskIds.filter((id): id is string => typeof id === "string" && id !== "") : [];
      setTaskIds(ids);
      await refreshQueueAfterChange();
    } catch {
      useAppStore.getState().pushToast({ kind: "error", title: t("add.failed", locale) });
    } finally {
      setBusy(false);
    }
  };
  if (taskIds.length) return <DownloadTasks url="" taskIds={taskIds} locale={locale} />;
  return (
    <div className="agent-chat-playlist">
      <p className="agent-chat-playlist__title">{title || t("chat.playlist.title", locale)}</p>
      <ul>
        {entries.map((entry) => (
          <li key={`${entry.index}-${entry.url}`}>
            <label>
              <input type="checkbox" checked={selected.has(entry.url)} disabled={!entry.available || busy} onChange={() => toggle(entry.url)} />
              <span>{entry.index}. {entry.title}</span>
            </label>
          </li>
        ))}
      </ul>
      <button type="button" className="primary compact" disabled={!selected.size || busy} onClick={() => void download()}>
        {t("chat.playlist.download", locale)}
      </button>
    </div>
  );
}

function DownloadTaskLine({ id, task, url, locale }: { id: string; task: TaskSnapshot | undefined; url: string; locale: Locale }) {
  if (!task) {
    return (
      <li className="agent-chat-download" data-task={id}>
        <span className="agent-chat-download__title">{url}</span>
        <span className="agent-chat-download__state">{t("status.pending", locale)}</span>
      </li>
    );
  }
  const view = presentTask(task, undefined, locale);
  const reveal = () => {
    void window.api.showItemInFolder(task.file_path).catch(() => {
      useAppStore.getState().pushToast({ kind: "error", title: t("error.openFolder", locale) });
    });
  };
  return (
    <li className={`agent-chat-download agent-chat-download--${view.tone}`} data-task={id}>
      <span className="agent-chat-download__title" title={task.title || url}>{task.title || url}</span>
      <span className="agent-chat-download__state">
        {view.label}{view.status === "downloading" ? ` ${Math.floor(view.progress)}%` : ""}
      </span>
      {view.status === "completed" && task.file_path && (
        <button type="button" className="text-button agent-chat-download__reveal" onClick={reveal}>
          <Icon name="folder" size={13} />{t("action.reveal", locale)}
        </button>
      )}
    </li>
  );
}

function DownloadTasks({ url, taskIds, locale }: { url: string; taskIds: string[]; locale: Locale }) {
  const tasks = useAppStore((s) => s.tasks);
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const missing = taskIds.some((id) => !byId.has(id));
  const refreshed = useRef(false);
  useEffect(() => {
    if (!missing || refreshed.current) return;
    refreshed.current = true;
    void refreshQueueAfterChange();
  }, [missing]);
  return (
    <ul className="agent-chat-downloads">
      {taskIds.map((id) => <DownloadTaskLine key={id} id={id} task={byId.get(id)} url={url} locale={locale} />)}
    </ul>
  );
}

function downloadHeadState(taskIds: string[], tasks: TaskSnapshot[], locale: Locale): { tone: ToolTone; label: string } {
  const matched = taskIds.map((id) => tasks.find((task) => task.id === id));
  if (matched.some((task) => !task || task.status === "pending" || task.status === "downloading" || task.status === "paused")) {
    return { tone: "running", label: t("chat.download.added", locale) };
  }
  if (matched.some((task) => task?.status === "failed")) {
    return { tone: "failed", label: t("chat.tool.failed", locale) };
  }
  if (matched.every((task) => task?.status === "completed")) {
    return { tone: "done", label: t("chat.download.done", locale) };
  }
  return { tone: "done", label: t("chat.download.added", locale) };
}

function ToolCard({ part, locale }: { part: ToolPart; locale: Locale }) {
  const name = getToolName(part);
  const key = `chat.tool.${name}`;
  const label = t(key, locale) === key ? name : t(key, locale);
  const download = downloadOutput(part);
  const playlist = playlistOutput(part);
  const tasks = useAppStore((s) => s.tasks);
  const downloadState = download ? downloadHeadState(download.taskIds, tasks, locale) : null;
  const tone = downloadState?.tone ?? toolTone(part);
  const result = download || playlist ? "" : compactResult(part);
  const stateLabel = playlist
    ? t("chat.playlist.pick", locale)
    : downloadState
      ? downloadState.label
      : t(`chat.tool.${tone}`, locale);
  return (
    <div className={`agent-chat-tool agent-chat-tool--${tone}`} data-tool={name}>
      <div className="agent-chat-tool__head">
        <span className="agent-chat-tool__dot" aria-hidden="true" />
        <span className="agent-chat-tool__name">{label}</span>
        <span className="agent-chat-tool__state">{stateLabel}</span>
      </div>
      {playlist && <PlaylistPicker choice={playlist} locale={locale} />}
      {download && <DownloadTasks url={download.url} taskIds={download.taskIds} locale={locale} />}
      {result && (
        <details className="agent-chat-tool__details" open={tone === "failed"}>
          <summary>{t("chat.tool.result", locale)}</summary>
          <pre className="agent-chat-tool__result">{result}</pre>
        </details>
      )}
    </div>
  );
}

function MessageBubble({ message, locale }: { message: UIMessage; locale: Locale }) {
  const user = message.role === "user";
  return (
    <article className={`agent-chat-message agent-chat-message--${user ? "user" : "assistant"}`} aria-label={t(user ? "chat.you" : "chat.assistant", locale)}>
      {!user && <span className="agent-chat-avatar"><BrandMark size={22} /></span>}
      <div className="agent-chat-message__body">
        {message.parts.map((part, index) => {
          if (part.type === "text") {
            return part.text ? <div key={index} className="agent-chat-bubble">{part.text}</div> : null;
          }
          if (isToolUIPart(part)) return <ToolCard key={part.toolCallId} part={part} locale={locale} />;
          return null;
        })}
      </div>
    </article>
  );
}

export function AgentChatPanel({ active = true, focusSignal = 0 }: { active?: boolean; focusSignal?: number }) {
  const locale = useLocale();
  const pending = useAppStore((s) => s.pendingAgentMessage);
  const endpoint = useRef<Promise<AgentChatEndpoint> | null>(null);
  const transport = useMemo(() => new DefaultChatTransport<UIMessage>({
    prepareSendMessagesRequest: async ({ id, messages, body }) => {
      endpoint.current ??= window.api.chat.getEndpoint().catch((error: unknown) => {
        endpoint.current = null;
        throw new Error(ipcMessage(error));
      });
      const { url, token } = await endpoint.current;
      return { api: url, headers: { Authorization: `Bearer ${token}` }, body: { ...body, id, messages } };
    },
  }), []);
  const { messages, sendMessage, status, stop, error, setMessages, clearError } = useChat({ transport });
  const [config, setConfig] = useState<AgentChatConfig | null>(null);
  const [form, setForm] = useState({ baseUrl: "", model: "", apiKey: "" });
  const [configOpen, setConfigOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [input, setInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const busy = status === "submitted" || status === "streaming";
  const configured = Boolean(config?.baseUrl && config.model);

  useEffect(() => {
    let alive = true;
    void window.api.chat.getConfig().then((next) => {
      if (!alive) return;
      setConfig(next);
      setForm({ baseUrl: next.baseUrl, model: next.model, apiKey: "" });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages, status]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setSaveMessage(null);
    try {
      const next = await window.api.chat.saveConfig({
        baseUrl: form.baseUrl,
        model: form.model,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey } : {}),
      });
      setConfig(next);
      setForm({ baseUrl: next.baseUrl, model: next.model, apiKey: "" });
      setSaveMessage({ ok: true, text: t("chat.saved", locale) });
    } catch (saveError) {
      setSaveMessage({ ok: false, text: `${t("chat.saveFailed", locale)}：${ipcMessage(saveError)}` });
    } finally {
      setSaving(false);
    }
  };

  const send = (text: string): boolean => {
    const value = text.trim();
    if (!value || busy) return false;
    clearError();
    void sendMessage({ text: value });
    return true;
  };

  const submit = (text: string) => {
    if (send(text)) setInput("");
  };

  useEffect(() => {
    if (!pending || busy || useAppStore.getState().pendingAgentMessage?.id !== pending.id) return;
    useAppStore.getState().consumeAgentMessage(pending.id);
    send(pending.text);
  }, [pending, busy]);

  const empty = messages.length === 0;

  useEffect(() => {
    if (active) inputRef.current?.focus();
  }, [active, focusSignal, empty]);

  useLayoutEffect(() => {
    const area = inputRef.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
  }, [input, empty]);

  const onInputKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit(input);
  };

  const clear = () => {
    if (busy) void stop();
    setMessages([]);
    clearError();
  };

  const configForm = configOpen && (
    <form className="agent-chat__config" aria-label={t("chat.configTitle", locale)} onSubmit={(event) => void save(event)}>
      <div className="agent-chat__config-head">
        <strong>{t("chat.configTitle", locale)}</strong>
        <button type="button" className="agent-chat__icon-button" aria-label={t("chat.configClose", locale)} onClick={() => setConfigOpen(false)}>
          <Icon name="close" size={14} />
        </button>
      </div>
      <div className="agent-chat__presets" role="group" aria-label={t("chat.presets", locale)}>
        <span>{t("chat.presets", locale)}</span>
        {PRESETS.map((preset) => (
          <button key={preset.label} type="button" className="secondary compact" aria-pressed={form.baseUrl === preset.baseUrl}
            onClick={() => setForm((current) => ({ ...current, baseUrl: preset.baseUrl, model: current.model || preset.model }))}>
            {preset.label}
          </button>
        ))}
      </div>
      <label>{t("chat.baseUrl", locale)}
        <input value={form.baseUrl} placeholder="https://api.openai.com/v1" spellCheck={false}
          onChange={(event) => setForm((current) => ({ ...current, baseUrl: event.target.value }))} />
      </label>
      <label>{t("chat.model", locale)}
        <input value={form.model} placeholder="gpt-4o-mini" spellCheck={false}
          onChange={(event) => setForm((current) => ({ ...current, model: event.target.value }))} />
      </label>
      <label>{t("chat.apiKey", locale)}
        <input type="password" value={form.apiKey} autoComplete="off" spellCheck={false}
          placeholder={config?.hasApiKey ? t("chat.apiKeySaved", locale) : "sk-…"}
          onChange={(event) => setForm((current) => ({ ...current, apiKey: event.target.value }))} />
      </label>
      <p className="agent-chat__hint">{t("chat.apiKeyHint", locale)}</p>
      <div className="agent-chat__config-actions">
        {saveMessage && <span role={saveMessage.ok ? "status" : "alert"} className={saveMessage.ok ? "agent-chat__ok" : "agent-chat__err"}>{saveMessage.text}</span>}
        <button type="submit" className="primary compact" disabled={saving}>{t(saving ? "chat.saving" : "chat.save", locale)}</button>
      </div>
    </form>
  );

  const composer = (
    <form className="agent-chat__composer" onSubmit={(event) => { event.preventDefault(); submit(input); }}>
      <textarea ref={inputRef} aria-label={t("chat.inputLabel", locale)} placeholder={t("chat.inputPlaceholder", locale)} rows={1}
        value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={onInputKey} />
      <div className="agent-chat__composer-foot">
        <button type="button" className={`agent-chat__model${configured ? "" : " agent-chat__model--empty"}`} aria-label={t("chat.configToggle", locale)}
          aria-expanded={configOpen} title={t("chat.configToggle", locale)} onClick={() => setConfigOpen((open) => !open)}>
          <span className="agent-chat__model-dot" aria-hidden="true" />
          <span className="agent-chat__model-name">{config?.model || t("chat.noModel", locale)}</span>
          <Icon name="chevron-down" size={12} />
        </button>
        {!empty && (
          <button type="button" className="agent-chat__ghost" onClick={clear}>
            <Icon name="plus" size={13} />{t("chat.clear", locale)}
          </button>
        )}
        <span className="agent-chat__keys">{t("chat.keysHint", locale)}</span>
        {busy ? (
          <button type="button" className="agent-chat__send agent-chat__send--stop" aria-label={t("chat.stop", locale)} title={t("chat.stop", locale)} onClick={() => void stop()}>
            <Icon name="stop" size={16} />
          </button>
        ) : (
          <button type="submit" className="agent-chat__send" aria-label={t("chat.send", locale)} title={t("chat.send", locale)} disabled={!input.trim()}>
            <Icon name="arrow-up" size={17} />
          </button>
        )}
      </div>
    </form>
  );

  const errorBar = error && (
    <div className="agent-chat__error" role="alert">
      <Icon name="warning" size={15} />
      <span><strong>{t("chat.requestFailed", locale)}</strong>{requestErrorMessage(error)}</span>
      <button type="button" className="text-button" onClick={clearError}>{t("chat.dismiss", locale)}</button>
    </div>
  );

  if (empty) {
    return (
      <section className="agent-chat agent-chat--empty" aria-label={t("chat.title", locale)}>
        <div className="agent-chat__hero">
          <BrandMark size={52} />
          <h3>{t("chat.emptyTitle", locale)}</h3>
          <p>{t("chat.emptyCopy", locale)}</p>
          {configForm}
          {errorBar}
          {composer}
          {config !== null && !configured && (
            <p className="agent-chat__hint-line">
              {t("chat.needConfig", locale)}
              <button type="button" className="agent-chat__link" onClick={() => setConfigOpen(true)}>{t("chat.setupModel", locale)}</button>
            </p>
          )}
          <div className="agent-chat__prompts">
            {QUICK_PROMPTS.map(({ key, icon }) => (
              <button key={key} type="button" className="agent-chat__chip" disabled={busy} onClick={() => submit(t(key, locale))}>
                <Icon name={icon} size={15} />{t(key, locale)}
              </button>
            ))}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="agent-chat" aria-label={t("chat.title", locale)}>
      <div className="agent-chat__messages" ref={listRef} aria-live="polite">
        {messages.map((message) => <MessageBubble key={message.id} message={message} locale={locale} />)}
        {status === "submitted" && (
          <div className="agent-chat__thinking" role="status" aria-label={t("chat.thinking", locale)}>
            <span className="agent-chat-avatar"><BrandMark size={22} /></span>
            <span className="agent-chat__dots" aria-hidden="true"><i /><i /><i /></span>
          </div>
        )}
      </div>
      <div className="agent-chat__dock">
        {configForm}
        {errorBar}
        {composer}
      </div>
    </section>
  );
}
