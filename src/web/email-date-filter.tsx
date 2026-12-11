import { CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

export type EmailDateRange = { label: string; start: Date; end: Date };

const presets = [
  { label: "Today", days: 1, offset: 0 },
  { label: "Yesterday", days: 1, offset: -1 },
  { label: "Last 3 days", days: 3, offset: 0 },
  { label: "Last 7 days", days: 7, offset: 0 },
  { label: "Last 15 days", days: 15, offset: 0 },
  { label: "Last 30 days", days: 30, offset: 0 },
] as const;
const monthLabel = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
const dayLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

function calendarDay(date: Date, offset = 0) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}

export function emailDateParams(range: EmailDateRange | null) {
  return { startAt: range?.start.toISOString() ?? "", endBefore: range ? calendarDay(range.end, 1).toISOString() : "" };
}

export function EmailDateFilter({ value, onChange }: { value: EmailDateRange | null; onChange: (range: EmailDateRange | null) => void }) {
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => new Date());
  const [start, setStart] = useState<Date | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const today = calendarDay(new Date());
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const dayCount = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const initialBlanks = first.getDay();
  const displayLabel = value?.label === "Custom range" && value ? `${shortDate.format(value.start)} to ${shortDate.format(value.end)}` : value?.label ?? "All time";

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  function apply(range: EmailDateRange | null) {
    onChange(range);
    close();
  }
  function pick(day: Date) {
    if (!start) { setStart(day); return; }
    apply({ label: "Custom range", start: day < start ? day : start, end: day < start ? start : day });
  }

  return (
    <div className="email-date" ref={root} onKeyDown={(event) => { if (open && event.key === "Escape") { event.preventDefault(); close(); } }}>
      <button ref={trigger} type="button" className="btn email-date-trigger" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => {
        if (!open) { setMonth(value?.end ?? new Date()); setStart(null); }
        setOpen(!open);
      }}><CalendarDays aria-hidden /> <span>{displayLabel}</span> <ChevronDown aria-hidden /></button>
      {open && <section className="email-date-panel" id={panelId} aria-label="Filter email by date">
        <div className="email-date-presets" aria-label="Date presets">
          <button type="button" className="btn ghost" aria-pressed={!value} onClick={() => apply(null)}>All time {!value && <Check aria-hidden />}</button>
          {presets.map(({ label, days, offset }) => <button key={label} type="button" className="btn ghost" aria-pressed={value?.label === label} onClick={() => {
            const end = calendarDay(today, offset);
            apply({ label, start: calendarDay(end, 1 - days), end });
          }}>{label} {value?.label === label && <Check aria-hidden />}</button>)}
        </div>
        <div className="email-date-calendar" aria-label="Custom range">
          <div className="email-calendar-head">
            <button className="btn ghost icon" type="button" aria-label="Previous month" onClick={() => setMonth(new Date(first.getFullYear(), first.getMonth() - 1, 1))}><ChevronLeft aria-hidden /></button>
            <strong aria-live="polite">{monthLabel.format(first)}</strong>
            <button className="btn ghost icon" type="button" aria-label="Next month" disabled={new Date(first.getFullYear(), first.getMonth() + 1, 1) > today} onClick={() => setMonth(new Date(first.getFullYear(), first.getMonth() + 1, 1))}><ChevronRight aria-hidden /></button>
          </div>
          <div className="email-calendar-days">
            {["S", "M", "T", "W", "T", "F", "S"].map((day, index) => <span className="email-calendar-weekday" aria-hidden key={`w${index}`}>{day}</span>)}
            {Array.from({ length: initialBlanks }, (_, index) => <span key={`blank${index}`} aria-hidden />)}
            {Array.from({ length: dayCount }, (_, index) => {
              const day = calendarDay(first, index);
              const active = start ? day.getTime() === start.getTime() : Boolean(value && day >= value.start && day <= value.end);
              const boundary = active && (start || day.getTime() === value?.start.getTime() || day.getTime() === value?.end.getTime());
              return <button type="button" key={index} className={`email-calendar-day${boundary ? " boundary" : ""}`} aria-label={dayLabel.format(day)} aria-current={day.getTime() === today.getTime() ? "date" : undefined} aria-pressed={active} disabled={day > today} onClick={() => pick(day)}>{day.getDate()}</button>;
            })}
          </div>
          <p className="email-date-hint" role="status">{start ? `Start: ${shortDate.format(start)}. Pick the end date.` : "Pick a start and end date."}</p>
        </div>
      </section>}
    </div>
  );
}
