import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";

import type { ContextMenuTemplateItem } from "../../../electron/preload";
import { getLocale, t, useLocale, type Locale } from "../../i18n";
import type { TaskSnapshot } from "../../lib/types";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { failureRecoveryFor } from "./failureRecovery";
import { toTaskVisualState } from "./taskPresentation";
import type { TaskCommands } from "./useTaskCommands";

const POSTPROCESSING_OPTIONS = [
  { value: "none", labelKey: "postprocess.none" },
  { value: "mp4", labelKey: "postprocess.mp4" },
  { value: "mp3", labelKey: "postprocess.mp3" },
  { value: "script", labelKey: "postprocess.script" },
] as const;

interface TaskActionsMenuProps {
  task: TaskSnapshot;
  commands: TaskCommands;
  onRename: () => void;
  onRetryRequested: () => Promise<void>;
}

interface VisibleMenuItem {
  id: string;
  label: string;
  enabled: boolean;
  checked: boolean;
  separator: boolean;
}

const menuShellStyle = {
  position: "relative",
  display: "inline-flex",
} as const;

const menuPanelStyle = {
  position: "fixed",
  zIndex: 30,
  minWidth: 196,
  padding: 8,
  borderRadius: 18,
  border: "1px solid var(--color-stroke-subtle)",
  background:
    "color-mix(in srgb, var(--color-surface-raised) 82%, rgba(255, 255, 255, 0.18))",
  boxShadow: "0 24px 60px rgba(15, 23, 42, 0.18)",
  backdropFilter: "blur(22px) saturate(1.15)",
} as const;

interface TaskMenuPosition {
  left: number;
  top: number;
  maxHeight: number;
  placement: "top" | "bottom";
}

const MENU_GAP = 8;
const VIEWPORT_PADDING = 8;

export function calculateTaskMenuPosition(
  trigger: DOMRect,
  menu: Pick<DOMRect, "width" | "height">,
  viewportWidth: number,
  viewportHeight: number,
  clipBounds: ReadonlyArray<{ left: number; top: number; right: number; bottom: number }> = [],
): TaskMenuPosition | null {
  if (
    trigger.bottom <= 0 ||
    trigger.top >= viewportHeight ||
    trigger.right <= 0 ||
    trigger.left >= viewportWidth ||
    clipBounds.some(clip => trigger.bottom <= clip.top || trigger.top >= clip.bottom ||
      trigger.right <= clip.left || trigger.left >= clip.right)
  ) {
    return null;
  }

  const availableBelow = Math.max(
    0,
    viewportHeight - trigger.bottom - MENU_GAP - VIEWPORT_PADDING,
  );
  const availableAbove = Math.max(
    0,
    trigger.top - MENU_GAP - VIEWPORT_PADDING,
  );
  const placement =
    availableBelow < menu.height && availableAbove > availableBelow
      ? "top"
      : "bottom";
  const maxHeight = Math.max(
    0,
    placement === "top" ? availableAbove : availableBelow,
  );
  const visibleHeight = Math.min(menu.height, maxHeight);
  const preferredTop =
    placement === "top"
      ? trigger.top - MENU_GAP - visibleHeight
      : trigger.bottom + MENU_GAP;
  const maxTop = Math.max(
    VIEWPORT_PADDING,
    viewportHeight - VIEWPORT_PADDING - visibleHeight,
  );
  const top = Math.min(
    maxTop,
    Math.max(VIEWPORT_PADDING, preferredTop),
  );
  const maxLeft = Math.max(
    VIEWPORT_PADDING,
    viewportWidth - VIEWPORT_PADDING - menu.width,
  );
  const left = Math.min(
    maxLeft,
    Math.max(VIEWPORT_PADDING, trigger.right - menu.width),
  );
  return { left, top, maxHeight, placement };
}

const menuItemStyle = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  width: "100%",
  padding: "8px 10px",
  border: 0,
  borderRadius: 12,
  background: "transparent",
  color: "var(--color-text-primary)",
  textAlign: "left",
  cursor: "pointer",
} as const;

const menuItemDisabledStyle = {
  opacity: 0.42,
  cursor: "default",
} as const;

const menuSeparatorStyle = {
  height: 1,
  margin: "6px 4px",
  background: "var(--color-stroke-subtle)",
} as const;

export function buildTaskContextTemplate(
  task: TaskSnapshot,
  locale: Locale = getLocale(),
): ContextMenuTemplateItem[] {
  const status = toTaskVisualState(task.status);
  const showDownloadOptions =
    status === "pending" ||
    status === "downloading" ||
    status === "paused" ||
    status === "failed";
  const optionEditable = status !== "downloading";
  const items: ContextMenuTemplateItem[] = [
    { id: "rename", label: t("action.rename", locale) },
    { id: "extract", label: t("action.recognize", locale) },
  ];

  if (status !== "completed") {
    items.push(
      { id: "separator-download", label: "", type: "separator" },
      {
        id: (task.priority ?? 0) > 0 ? "priority-normal" : "priority-high",
        label: task.group_id?.trim()
          ? t((task.priority ?? 0) > 0 ? "menu.groupPriorityNormal" : "menu.groupPriorityHigh", locale)
          : t((task.priority ?? 0) > 0 ? "menu.priorityNormal" : "menu.priorityHigh", locale),
      },
    );
  }
  if (showDownloadOptions) {
    items.push(
      {
        id: "audio-toggle",
        label: t(task.audio_only ? "menu.audioOff" : "menu.audio", locale),
        enabled: optionEditable,
      },
      ...POSTPROCESSING_OPTIONS.map((option) => ({
        id: `pp:${option.value}`,
        label: t(option.labelKey, locale),
        enabled: optionEditable,
      })),
    );
  }
  if (status !== "completed" && status !== "downloading") {
    items.push({ id: "login:auto", label: t("task.loginAuto", locale), type: "radio", checked: task.login_mode === "auto" }, { id: "login:inherit", label: t("task.loginDefault", locale), type: "radio", checked: (task.login_mode ?? "inherit") === "inherit" }, { id: "login:none", label: t("task.loginNone", locale), type: "radio", checked: task.login_mode === "none" });
  }
  if (status === "downloading") items.push({ id: "pause", label: t("action.pause", locale) });
  if (status === "paused") items.push({ id: "resume", label: t("action.continue", locale) });
  if (status === "pending" || status === "downloading" || status === "paused") {
    items.push({ id: "cancel", label: t("action.cancelDownload", locale) });
  }
  if (
    status === "cancelled" ||
    (status === "failed" && failureRecoveryFor(task.error_code).retryable)
  ) {
    items.push({ id: "retry", label: t(status === "failed" ? "action.retry" : "action.downloadAgain", locale) });
  }
  if (status === "completed" && task.file_path) {
    items.push(
      { id: "open", label: t("action.open", locale) },
      { id: "reveal", label: t("action.reveal", locale) },
      { id: "harness", label: t("action.runHarness", locale) },
    );
  }
  if (status === "failed") {
    const recovery = failureRecoveryFor(task.error_code);
    for (const action of recovery.actions) {
      if (action === "recognize" || action === "withoutLogin") continue;
      const labels = { login: "recovery.accountSettings", network: "recovery.network", updateTool: "recovery.updateTool", downloadSettings: "recovery.downloadSettings", appDownload: "recovery.appDownload", diagnostics: "recovery.diagnostics" } as const;
      items.push({ id: `recovery:${action}`, label: t(labels[action], locale) });
    }
    if (!recovery.actions.includes("diagnostics")) items.push({ id: "recovery:diagnostics", label: t("recovery.diagnostics", locale) });
  }
  if (status === "completed" || status === "failed" || status === "cancelled") {
    items.push({ id: "remove", label: t("action.remove", locale) });
  }
  return items;
}

export async function dispatchTaskAction(
  actionId: string,
  task: TaskSnapshot,
  commands: TaskCommands,
  startRename: () => void,
  requestRetry: () => Promise<void>,
): Promise<void> {
  switch (actionId) {
    case "recovery:login": return commands.openSettings("cookies");
    case "recovery:network": return commands.openSettings("network");
    case "recovery:updateTool": return commands.openSettings("downloadTool");
    case "recovery:downloadSettings": return commands.openSettings("download");
    case "recovery:appDownload": return commands.openAppDownload();
    case "recovery:diagnostics": return commands.exportDiagnostics();
    case "login:auto":
      return commands.update({ login_mode: "auto" });
    case "login:inherit":
      return commands.update({ login_mode: "inherit" });
    case "login:none":
      return commands.update({ login_mode: "none" });
    case "rename":
      startRename();
      return;
    case "extract":
      return commands.recognizePage();
    case "priority-high":
      return commands.update({ priority: 1 });
    case "priority-normal":
      return commands.update({ priority: 0 });
    case "audio-toggle":
      return commands.update({ audio_only: !task.audio_only });
    case "pause":
      return commands.run("download.pause");
    case "resume":
      return commands.run("download.resume");
    case "cancel":
      return commands.run("download.cancel");
    case "retry":
      return requestRetry();
    case "remove":
      return commands.run("download.remove");
    case "open":
      return commands.open();
    case "reveal":
      return commands.reveal();
    case "harness":
      return commands.runHarnessPostProcess();
    default:
      if (actionId.startsWith("pp:")) {
        return commands.update({ postprocessing: actionId.slice(3) });
      }
      throw new Error(`Unknown task action: ${actionId}`);
  }
}

function toVisibleMenuItems(task: TaskSnapshot, locale: Locale): VisibleMenuItem[] {
  const activePostprocessing = task.postprocessing ?? "none";
  return buildTaskContextTemplate(task, locale).map((item) => ({
    id: item.id,
    label: item.label,
    enabled: item.enabled !== false,
    checked: item.id.startsWith("login:") ? item.id === "login:" + (task.login_mode ?? "inherit") : item.id === `pp:${activePostprocessing}`,
    separator: item.type === "separator",
  }));
}

export function TaskActionsMenu({
  task,
  commands,
  onRename,
  onRetryRequested,
}: TaskActionsMenuProps) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TaskMenuPosition | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<"first" | "last" | null>(null);
  const items = useMemo(() => toVisibleMenuItems(task, locale), [task, locale]);

  const focusMenuItem = (target: "first" | "last") => {
    const focusable = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"], [role="menuitemradio"]',
      ) ?? [],
    ).filter((button) => !button.disabled);
    if (focusable.length === 0) return;
    if (target === "last") {
      focusable.at(-1)?.focus();
      return;
    }
    focusable[0]?.focus();
  };

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      queueMicrotask(() => triggerRef.current?.focus());
    }
  };

  const openMenu = (focusTarget: "first" | "last" | null = null) => {
    pendingFocusRef.current = focusTarget;
    setPosition(null);
    setOpen(true);
  };

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const menuRect = menu.getBoundingClientRect();
    const clipBounds = [];
    for (let parent = trigger.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const rect = parent.getBoundingClientRect();
      const clips = (overflow: string) => ["auto", "scroll", "hidden", "clip"].includes(overflow);
      clipBounds.push({
        left: clips(style.overflowX) ? rect.left : -Infinity,
        right: clips(style.overflowX) ? rect.right : Infinity,
        top: clips(style.overflowY) ? rect.top : -Infinity,
        bottom: clips(style.overflowY) ? rect.bottom : Infinity,
      });
    }
    const nextPosition = calculateTaskMenuPosition(
      trigger.getBoundingClientRect(),
      {
        width: Math.max(menu.scrollWidth, menuRect.width),
        height: Math.max(menu.scrollHeight, menuRect.height),
      },
      window.innerWidth,
      window.innerHeight,
      clipBounds,
    );
    if (!nextPosition) {
      setPosition(null);
      setOpen(false);
      return;
    }
    setPosition(nextPosition);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [items, open, updatePosition]);

  useEffect(() => {
    if (!open) return;

    window.dispatchEvent(
      new CustomEvent<string>("downany:task-menu-open", {
        detail: task.id,
      }),
    );

    if (pendingFocusRef.current) {
      queueMicrotask(() => {
        if (pendingFocusRef.current) {
          focusMenuItem(pendingFocusRef.current);
          pendingFocusRef.current = null;
        }
      });
    }

    const closeForOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !rootRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const closeForEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeMenu(true);
    };
    const closeForOtherMenu = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== task.id) {
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", closeForOutsidePointer);
    document.addEventListener("keydown", closeForEscape);
    window.addEventListener("downany:task-menu-open", closeForOtherMenu);
    return () => {
      document.removeEventListener("pointerdown", closeForOutsidePointer);
      document.removeEventListener("keydown", closeForEscape);
      window.removeEventListener("downany:task-menu-open", closeForOtherMenu);
    };
  }, [open, task.id]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openMenu("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openMenu("last");
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const focusable = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"], [role="menuitemradio"]',
      ) ?? [],
    ).filter((button) => !button.disabled);
    if (focusable.length === 0) return;
    const currentIndex = focusable.findIndex((button) => button === document.activeElement);

    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % focusable.length;
        focusable[nextIndex]?.focus();
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        const nextIndex =
          currentIndex < 0
            ? focusable.length - 1
            : (currentIndex - 1 + focusable.length) % focusable.length;
        focusable[nextIndex]?.focus();
        break;
      }
      case "Home":
        event.preventDefault();
        focusable[0]?.focus();
        break;
      case "End":
        event.preventDefault();
        focusable.at(-1)?.focus();
        break;
      default:
        break;
    }
  };

  return (
    <div className="task-actions-menu" ref={rootRef} style={menuShellStyle}>
      <IconButton
        ref={triggerRef}
        icon="more"
        label={t("action.more", locale)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `task-actions-menu-${task.id}` : undefined}
        onClick={() => {
          if (open) {
            closeMenu();
            return;
          }
          openMenu("first");
        }}
        onKeyDown={handleTriggerKeyDown}
      />
      {open
        ? createPortal(
            <div
              id={`task-actions-menu-${task.id}`}
              ref={menuRef}
              className="task-actions-menu__panel"
              role="menu"
              data-task-id={task.id}
              data-placement={position?.placement}
              style={
                {
                  ...menuPanelStyle,
                  left: position?.left ?? 0,
                  top: position?.top ?? 0,
                  maxHeight: position?.maxHeight,
                  overflowY: "auto",
                  visibility: position ? "visible" : "hidden",
                } satisfies CSSProperties
              }
              onKeyDown={handleMenuKeyDown}
            >
              {items.map((item) => {
                if (item.separator) {
                  return (
                    <div
                      key={item.id}
                      className="task-actions-menu__separator"
                      aria-hidden="true"
                      style={menuSeparatorStyle}
                    />
                  );
                }
                const radio = item.id.startsWith("pp:") || item.id.startsWith("login:");
                return (
                  <button
                    key={item.id}
                    type="button"
                    role={radio ? "menuitemradio" : "menuitem"}
                    aria-checked={radio ? item.checked : undefined}
                    disabled={!item.enabled}
                    className="task-actions-menu__item"
                    style={{
                      ...menuItemStyle,
                      ...(!item.enabled ? menuItemDisabledStyle : {}),
                    }}
                    onClick={() => {
                      setOpen(false);
                      void dispatchTaskAction(
                        item.id,
                        task,
                        commands,
                        onRename,
                        onRetryRequested,
                      );
                    }}
                  >
                    {item.checked ? (
                      <Icon name="check" size={14} />
                    ) : (
                      <span style={{ width: 14 }} />
                    )}
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
