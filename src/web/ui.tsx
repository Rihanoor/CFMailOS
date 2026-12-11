import { AlertTriangle, Check, CheckCircle2, Copy, Info, X, XCircle } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ApiError } from "./api";

// ---------------------------------------------------------------------------
// Page scaffolding
// ---------------------------------------------------------------------------

export function PageHead({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function Panel({ title, description, actions, children, flush }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
  return (
    <section className="panel">
      {(title || actions) && (
        <div className="panel-head">
          <div>
            {title && <h2>{title}</h2>}
            {description && <p>{description}</p>}
          </div>
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      {flush ? children : <div className="panel-body">{children}</div>}
    </section>
  );
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      {icon}
      <strong>{title}</strong>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return <div className="center-fill" role="status">{label}</div>;
}

export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  return <Notice tone="bad">{message}</Notice>;
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "bad" | "ok"; children: ReactNode }) {
  const Icon = tone === "bad" ? XCircle : tone === "warn" ? AlertTriangle : tone === "ok" ? CheckCircle2 : Info;
  return (
    <div className={`notice ${tone === "info" ? "" : tone}`} role={tone === "bad" ? "alert" : undefined}>
      <Icon aria-hidden />
      <div>{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

type Tone = "ok" | "warn" | "bad" | "info" | "idle";

const STATUS_TONE: Record<string, Tone> = {
  verified: "ok", delivered: "ok", success: "ok", enabled: "ok", active: "ok", sent: "ok",
  opened: "info", clicked: "info", queued: "idle", pending: "warn", partially_verified: "warn", delivery_delayed: "warn", attempting: "warn",
  not_started: "idle", disabled: "idle", canceled: "idle",
  failed: "bad", bounced: "bad", complained: "bad", suppressed: "bad", missing: "bad",
};

export function statusLabel(status: string): string {
  const labels: Record<string, string> = { delivery_delayed: "Delayed", partially_verified: "Partially verified", not_started: "Not started" };
  return labels[status] ?? status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, " ");
}

export function Status({ value, label, compact }: { value: string; label?: string; compact?: boolean }) {
  const tone = STATUS_TONE[value] ?? "idle";
  return <span className={`status ${tone === "idle" ? "" : tone}${compact ? " status-compact" : ""}`}>{label ?? statusLabel(value)}</span>;
}

/** The delivery trail: queued → sent → delivered → engaged, coloured by outcome. */
export function Trail({ event }: { event: string }) {
  const steps: Record<string, number> = { queued: 1, sent: 2, delivery_delayed: 2, delivered: 3, opened: 4, clicked: 4, bounced: 2, failed: 1, complained: 3, suppressed: 1 };
  const filled = steps[event] ?? 1;
  const tone = ["bounced", "failed", "complained", "suppressed"].includes(event) ? "bad" : event === "delivery_delayed" ? "warn" : event === "opened" || event === "clicked" ? "engaged" : "";
  return (
    <span className="trail-cell">
      <span className={`trail ${tone}`} aria-hidden>
        {[1, 2, 3, 4].map((step) => <i key={step} className={step <= filled ? "on" : ""} />)}
      </span>
      <span className="trail-label">{statusLabel(event)}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function CopyValue({ value, display, wrap }: { value: string; display?: string; wrap?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`copy ${wrap ? "wrap" : ""}`}>
      <code>{display ?? value}</code>
      <button type="button" className="btn ghost sm icon" aria-label="Copy" onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        });
      }}>
        {copied ? <Check /> : <Copy />}
      </button>
    </div>
  );
}

export function Modal({ open, onClose, title, description, children, wide }: { open: boolean; onClose: () => void; title: string; description?: ReactNode; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      // showModal() focuses the first focusable element (the close button); start in the first field instead.
      dialog.querySelector<HTMLElement>(".modal-body :is(input:not([type=hidden]):not([type=radio]):not([type=checkbox]), textarea, select):not(:disabled)")?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} className={`modal ${wide ? "wide" : ""}`} aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined} onClose={onClose} onCancel={(event) => { event.preventDefault(); onClose(); }}>
      {open && (
        <>
          <div className="modal-head">
            <div>
              <h2 id={titleId}>{title}</h2>
              {description && <p id={descriptionId}>{description}</p>}
            </div>
            <button type="button" className="btn ghost icon" aria-label="Close" onClick={onClose}><X /></button>
          </div>
          <div className="modal-body">{children}</div>
        </>
      )}
    </dialog>
  );
}

export function ConfirmButton({ children, confirm, onConfirm, className = "btn danger", disabled }: { children: ReactNode; confirm: string; onConfirm: () => Promise<unknown> | void; className?: string; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <button type="button" className={className} disabled={busy || disabled} onClick={async () => {
      if (!window.confirm(confirm)) return;
      setBusy(true);
      try {
        await onConfirm();
      } catch (error) {
        toast(errorMessage(error), "bad");
      } finally {
        setBusy(false);
      }
    }}>
      {children}
    </button>
  );
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return String(error);
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

type ToastFn = (message: string, tone?: "ok" | "bad") => void;
const ToastContext = createContext<ToastFn>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<{ id: number; message: string; tone: "ok" | "bad" }[]>([]);
  const push = useCallback<ToastFn>((message, tone = "ok") => {
    const id = Date.now() + Math.random();
    setItems((current) => [...current, { id, message, tone }]);
    setTimeout(() => setItems((current) => current.filter((item) => item.id !== id)), tone === "bad" ? 6000 : 3200);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toast-stack" aria-live="polite">
        {items.map((item) => <div key={item.id} className={`toast ${item.tone === "bad" ? "bad" : ""}`}>{item.message}</div>)}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastFn {
  return useContext(ToastContext);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}
