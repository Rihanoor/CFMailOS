import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Paperclip, Search, Send } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, projectUrl, type Domain, type EmailDetail, type EmailSummary, type Page } from "../api";
import { Gated, pk } from "../app";
import { EmailDateFilter, emailDateParams, type EmailDateRange } from "../email-date-filter";
import { bytes, dateTime, Empty, ErrorNotice, errorMessage, Field, Loading, Modal, Notice, PageHead, Panel, Status, statusLabel, timeAgo, Trail, useToast } from "../ui";

const STATUSES = ["queued", "sent", "delivered", "delivery_delayed", "opened", "clicked", "bounced", "complained", "failed", "suppressed"];

export function useInfiniteList<T extends { id: string }>(key: unknown[], path: string, params: Record<string, string>) {
  return useInfiniteQuery({
    queryKey: [...key, params],
    initialPageParam: "",
    queryFn: ({ pageParam }) => {
      const search = new URLSearchParams(Object.entries({ ...params, ...(pageParam ? { after: pageParam } : {}) }).filter(([, v]) => v));
      return api<Page<T>>(`${path}${search.size ? `?${search}` : ""}`);
    },
    getNextPageParam: (last) => (last.hasMore ? last.data.at(-1)?.id : undefined),
  });
}

export function EmailsPage() {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [dateRange, setDateRange] = useState<EmailDateRange | null>(null);
  const [composing, setComposing] = useState(false);
  const list = useInfiniteList<EmailSummary>(pk("emails"), "/emails", { q, status, ...emailDateParams(dateRange) });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <div className="page">
      <PageHead title="Emails" description="Everything this project has sent, with its delivery status." actions={<Gated roles={["owner", "admin", "developer"]}><button className="btn primary" onClick={() => setComposing(true)}><Send />Send email</button></Gated>} />
      <div className="toolbar">
        <EmailDateFilter value={dateRange} onChange={setDateRange} />
        <div className="search"><Search aria-hidden /><input className="input" placeholder="Search recipient, subject or ID" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search emails" /></div>
        <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
          <option value="">All statuses</option>
          {STATUSES.map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
        </select>
      </div>
      <section className="panel">
        {list.isPending ? <Loading /> : list.error ? <div className="panel-body"><ErrorNotice error={list.error} /></div> : rows.length === 0 ? (
          <Empty icon={<Send />} title={q || status || dateRange ? "No emails match" : "No emails yet"}>{q || status || dateRange ? "Try a different search, status, or date range." : "Send your first email through the API or with the Send email button."}</Empty>
        ) : (
          <>
            <div className="table-wrap"><table className="table">
              <thead><tr><th>To</th><th>Status</th><th className="hide-sm">Subject</th><th className="hide-sm email-from">From</th><th className="num">Sent</th></tr></thead>
              <tbody>
                {rows.map((email) => (
                  <tr key={email.id} className="clickable" onClick={() => navigate(`/emails/${email.id}`)}>
                    <td><div className="cell-main">{email.to.join(", ")}</div><div className="cell-sub email-subject-mobile">{email.subject}</div></td>
                    <td><Status value={email.lastEvent} compact /></td>
                    <td className="hide-sm"><div className="cell-main" title={email.subject}>{email.subject}</div></td>
                    <td className="hide-sm email-from"><div className="cell-sub">{email.from}</div></td>
                    <td className="when num" title={dateTime(email.createdAt)}>{timeAgo(email.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
            {list.hasNextPage && <div className="load-more"><button className="btn sm" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? "Loading…" : "Load more"}</button></div>}
          </>
        )}
      </section>
      <Compose open={composing} onClose={() => setComposing(false)} />
    </div>
  );
}

function Compose({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const domains = useQuery({ queryKey: pk("domains"), queryFn: () => api<{ data: Domain[] }>("/domains"), enabled: open });
  const senders = domains.data?.data.filter((d) => d.sending.enabled && d.sending.status === "verified") ?? [];
  const [preferredDomain, setPreferredDomain] = useState("");
  const selectedDomain = senders.find((domain) => domain.name === preferredDomain)?.name ?? senders[0]?.name ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const local = String(form.get("local") || "hello");
    const domain = String(form.get("domain"));
    const name = String(form.get("name") || "");
    const body = String(form.get("body") || "");
    setBusy(true);
    setError(null);
    try {
      const { id } = await api<{ id: string }>("/emails/send", {
        body: {
          from: name ? `${name} <${local}@${domain}>` : `${local}@${domain}`,
          to: String(form.get("to")).split(",").map((s) => s.trim()).filter(Boolean),
          subject: form.get("subject"),
          ...(form.get("format") === "html" ? { html: body } : { text: body }),
        },
      });
      toast("Email queued");
      await queryClient.invalidateQueries({ queryKey: pk("emails") });
      onClose();
      navigate(`/emails/${id}`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Send email" description="Sends through this project like an API call would." wide>
      {domains.isPending ? <Loading /> : senders.length === 0 ? (
        <Notice tone="warn">No verified sending domain yet. <Link to="/domains">Add and verify a domain</Link> first.</Notice>
      ) : (
        <form onSubmit={submit}>
          <div className="compose-sender">
            <Field label="From name"><input className="input" name="name" placeholder="Acme" /></Field>
            <Field label="From username"><input className="input" name="local" placeholder="hello" required /></Field>
            <Field label="Sending domain">
              <select className="select" name="domain" value={selectedDomain} onChange={(event) => setPreferredDomain(event.target.value)}>
                {senders.map((d) => <option key={d.id} value={d.name}>{d.name}</option>)}
              </select>
            </Field>
          </div>
          <p className="compose-domain"><span>Sending from</span> <bdi>{selectedDomain}</bdi></p>
          <Field label="To" hint="Separate several recipients with commas."><input className="input" name="to" type="text" placeholder="someone@example.com" required /></Field>
          <Field label="Subject"><input className="input" name="subject" required /></Field>
          <Field label="Body">
            <textarea className="textarea" name="body" required placeholder="<p>Hello!</p>" />
          </Field>
          <fieldset className="compose-format">
            <legend>Body format</legend>
            <label className="check"><input type="radio" name="format" value="html" defaultChecked /><span>HTML</span></label>
            <label className="check"><input type="radio" name="format" value="text" /><span>Plain text</span></label>
          </fieldset>
          {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
          <div className="form-actions">
            <button type="button" className="btn" onClick={onClose}>Cancel</button>
            <button className="btn primary" disabled={busy}><Send />{busy ? "Sending…" : "Send email"}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

const STAMP: Record<string, { label: string; tone: string }> = {
  sent: { label: "Sent", tone: "ok" },
  delivered: { label: "Deliv-ered", tone: "ok" },
  delivery_delayed: { label: "De-layed", tone: "warn" },
  opened: { label: "Opened", tone: "info" },
  clicked: { label: "Clicked", tone: "info" },
  bounced: { label: "Bounced", tone: "bad" },
  complained: { label: "Spam", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
  suppressed: { label: "Sup-pressed", tone: "bad" },
};

function eventDescription(event: EmailDetail["events"][number]): string | null {
  const data = event.data as Record<string, Record<string, string> | string | undefined>;
  const pick = (group: string, key: string) => (typeof data[group] === "object" ? (data[group] as Record<string, string>)[key] : undefined);
  if (event.type === "clicked") return typeof data.link === "string" ? data.link : null;
  if (event.type === "bounced") return pick("bounce", "reason") ?? pick("delivery", "smtpResponse") ?? null;
  if (event.type === "failed") return typeof data.reason === "string" ? data.reason : pick("failure", "reason") ?? pick("rejection", "detail") ?? null;
  if (event.type === "suppressed") return Array.isArray(data.recipients) ? `Removed: ${(data.recipients as string[]).join(", ")}` : typeof data.reason === "string" ? data.reason : null;
  if (event.type === "delivered") return pick("delivery", "smtpResponse") ?? null;
  if (event.type === "delivery_delayed") return pick("delivery", "smtpResponse") ?? null;
  return null;
}

export function EmailDetailPage() {
  const { id } = useParams();
  const query = useQuery({ queryKey: pk("email", id), queryFn: () => api<EmailDetail>(`/emails/${id}`), refetchInterval: (q) => (q.state.data && ["queued", "sent"].includes(q.state.data.lastEvent) ? 4000 : false) });
  const [tab, setTab] = useState<"html" | "text">("html");
  if (query.isPending) return <Loading />;
  if (query.error) return <div className="page"><ErrorNotice error={query.error} /></div>;
  const email = query.data;
  const showTab = email.hasHtml ? tab : "text";

  return (
    <div className="page">
      <Link to="/emails" className="back"><ArrowLeft />Emails</Link>
      <PageHead title={email.subject} description={<Trail event={email.lastEvent} />} />
      {email.error && <Notice tone="bad"><strong>{email.error.code}</strong>: {email.error.message}</Notice>}
      <div className="split">
        <div className="stack" style={{ gap: 20 }}>
          <section className="panel">
            <div className="tabs" role="tablist">
              {email.hasHtml && <button role="tab" aria-selected={showTab === "html"} onClick={() => setTab("html")}>Preview</button>}
              <button role="tab" aria-selected={showTab === "text"} onClick={() => setTab("text")}>Plain text</button>
            </div>
            {!email.contentAvailable ? <div className="empty"><p>The body was deleted by this project's retention policy.</p></div>
              : showTab === "html" ? <iframe className="preview-frame" title="Email preview" sandbox="allow-popups allow-popups-to-escape-sandbox" src={projectUrl(`/emails/${email.id}/preview`)} />
              : <pre className="panel-body" style={{ margin: 0, whiteSpace: "pre-wrap", fontFamily: "var(--font-mono)", fontSize: 13 }}>{email.text ?? "This email has no plain-text part."}</pre>}
          </section>
          <Panel title="Details">
            <dl className="kv">
              <dt>From</dt><dd>{email.from}</dd>
              <dt>To</dt><dd>{email.to.join(", ")}</dd>
              {email.cc.length > 0 && <><dt>CC</dt><dd>{email.cc.join(", ")}</dd></>}
              {email.bcc.length > 0 && <><dt>BCC</dt><dd>{email.bcc.join(", ")}</dd></>}
              {email.replyTo.length > 0 && <><dt>Reply-To</dt><dd>{email.replyTo.join(", ")}</dd></>}
              {email.tags.length > 0 && <><dt>Tags</dt><dd className="row" style={{ flexWrap: "wrap" }}>{email.tags.map((t) => <span key={t.name} className="tag">{t.name}={t.value}</span>)}</dd></>}
              {email.attachments.length > 0 && <><dt>Attachments</dt><dd>{email.attachments.map((a) => <div key={a.filename} className="row small"><Paperclip size={13} />{a.filename} <span className="muted">{bytes(a.size)}</span></div>)}</dd></>}
              <dt>Email ID</dt><dd className="mono">{email.id}</dd>
              {email.providerMessageId && <><dt>Message-ID</dt><dd className="mono small">{email.providerMessageId}</dd></>}
              <dt>Sent with</dt><dd>{email.source === "api" ? `API key ${email.apiKeyName ?? "(deleted)"}` : email.source === "dashboard" ? "Dashboard" : "System"}</dd>
              <dt>Tracking</dt><dd>{[email.openTracking && "Opens", email.clickTracking && "Clicks"].filter(Boolean).join(" and ") || "Off"}</dd>
              <dt>Created</dt><dd>{dateTime(email.createdAt)}</dd>
            </dl>
          </Panel>
        </div>
        <Panel title="Timeline">
          <ol className="timeline">
            <li>
              <span className="stamp">Queued</span>
              <div className="timeline-body"><strong>Accepted</strong><time>{dateTime(email.createdAt)}</time></div>
            </li>
            {email.events.map((event) => {
              const stamp = STAMP[event.type] ?? { label: event.type, tone: "" };
              const description = eventDescription(event);
              return (
                <li key={event.id}>
                  <span className={`stamp ${stamp.tone}`}>{stamp.label.split("-").map((part, i, all) => <span key={i}>{part}{i < all.length - 1 ? "-" : ""}<br /></span>)}</span>
                  <div className="timeline-body">
                    <strong>{statusLabel(event.type)}{event.recipient ? <span className="muted" style={{ fontWeight: 400 }}> · {event.recipient}</span> : null}</strong>
                    <time>{dateTime(event.occurredAt)}</time>
                    {description && <p>{description}</p>}
                  </div>
                </li>
              );
            })}
          </ol>
          {email.lastEvent === "sent" && <p className="muted small" style={{ marginBottom: 0 }}>Waiting for the receiving server's response. Delivery events usually arrive within a minute.</p>}
        </Panel>
      </div>
    </div>
  );
}
