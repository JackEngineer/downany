import { useEffect, useId, useRef } from "react";

import { t, useLocale } from "../i18n";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open, title, message, confirmLabel, busy = false, onConfirm, onCancel,
}: ConfirmDialogProps) {
  const locale = useLocale();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    cancel.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (open && busy) root.current?.focus();
  }, [open, busy]);

  if (!open) return null;
  return (
    <div className="dialog-backdrop" role="presentation" onClick={() => { if (!busy) onCancel(); }}>
      <div
        ref={root}
        className="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-busy={busy || undefined}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-message`}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) onCancel();
          }
          if (event.key !== "Tab") return;
          const nodes = Array.from(root.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") || []);
          const first = nodes[0];
          const last = nodes.at(-1);
          if (!first) {
            event.preventDefault();
            root.current?.focus();
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <h2 id={`${id}-title`}>{title}</h2>
        <p id={`${id}-message`}>{message}</p>
        <div className="dialog-actions">
          <button ref={cancel} type="button" disabled={busy} onClick={onCancel}>{t("action.cancel", locale)}</button>
          <button type="button" className="danger" disabled={busy} onClick={onConfirm}>
            {busy ? t("action.processing", locale) : confirmLabel || t("action.confirm", locale)}
          </button>
        </div>
      </div>
    </div>
  );
}
