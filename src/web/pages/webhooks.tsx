import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, Plus, RotateCw, Send, Webhook as WebhookIcon } from "lucide-react";
import { Fragment, useState, type FormEvent } from "react";
import { DOMAIN_EVENTS, EMAIL_EVENTS } from "../../shared/types";
import { api } from "../api";
import { pk, useCan } from "../app";
import { ConfirmButton, CopyValue, dateTime, Empty, ErrorNotice, errorMessage, Field, Loading, Modal, Notice, PageHead, Panel, Status, timeAgo, useToast } from "../ui";
import { useInfiniteList } from "./emails";

interface WebhookRow { id: string; endpoint: string; events: string[]; status: "enabled" | "disabled"; createdAt: string; last24h: Record<string, number> }
interface Delivery { id: string; eventType: string; status: string; attempts: number; responseStatus: number | null; responseBody: string | null; error: string | null; payload: unknown; createdAt: string; lastAttemptAt: string | null }

export function WebhooksPage() {
  const query = useQuery({ queryKey: pk("webhooks"), queryFn: () => api<{ data: WebhookRow[] }>("/webhooks") });
  const canManage = useCan("owner", "admin");
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const hooks = query.data?.data ?? [];
  const current = hooks.find((h) => h.id === selected) ?? hooks[0] ?? null;

  return (
    <div className="page">
      <PageHead
        title="Webhooks"
        description="CFMailOS POSTs events to your endpoints, signed the same way Resend signs them, so existing verification code keeps working."
        actions={canManage && <button className="btn primary" onClick={() => setCreating(true)}><Plus />Add endpoint</button>}
      />
      {query.isPending ? <Loading /> : query.error ? <ErrorNotice error={query.error} /> : hooks.length === 0 ? (
        <div className="panel"><Empty icon={<WebhookIcon />} title="No endpoints" action={canManage && <button className="btn primary" onClick={() => setCreating(true)}><Plus />Add endpoint</button>}>
          Get notified when emails are delivered, bounce, get opened or arrive.
        </Empty></div>
      ) : (
        <>
          <section className="panel">
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Endpoint</th><th>Events</th><th className="hide-sm">Last 24 hours</th><th className="num">Status</th></tr></thead>
              <tbody>
                {hooks.map((hook) => (
                  <tr key={hook.id} className={`clickable ${current?.id === hook.id ? "selected" : ""}`} onClick={() => setSelected(hook.id)}>
                    <td className="mono small">{hook.endpoint}</td>
                    <td className="small">{hook.events.length === EMAIL_EVENTS.length + DOMAIN_EVENTS.length ? "All events" : `${hook.events.length} event${hook.events.length === 1 ? "" : "s"}`}</td>
                    <td className="hide-sm small">{(hook.last24h.success ?? 0)} delivered{hook.last24h.failed ? <span className="text-bad"> · {hook.last24h.failed} failed</span> : null}</td>
                    <td className="num"><Status value={hook.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </section>
          {current && <WebhookDetail key={current.id} hook={current} canManage={canManage} />}
        </>
      )}
      <WebhookForm open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

function WebhookDetail({ hook, canManage }: { hook: WebhookRow; canManage: boolean }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [secret, setSecret] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const deliveries = useInfiniteList<Delivery>(pk("deliveries", hook.id), `/webhooks/${hook.id}/deliveries`, {});
  const rows = deliveries.data?.pages.flatMap((p) => p.data) ?? [];

  async function invalidate() {
    await queryClient.invalidateQueries({ queryKey: pk("webhooks") });
    await queryClient.invalidateQueries({ queryKey: pk("deliveries", hook.id) });
  }

  async function run(action: () => Promise<unknown>, success: string) {
    try {
      await action();
      await invalidate();
      toast(success);
    } catch (error) {
      toast(errorMessage(error), "bad");
    }
  }

  return (
    <div className="split" style={{ marginTop: 20 }}>
      <Panel title="Deliveries" description="Failed deliveries are retried with backoff for about 28 hours." actions={<button className="btn ghost sm" onClick={() => void invalidate()}><RotateCw />Refresh</button>} flush>
        {deliveries.isPending ? <Loading /> : rows.length === 0 ? <div className="empty"><p>No deliveries yet. Send a test event to try the endpoint.</p></div> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Event</th><th>Status</th><th className="hide-sm">Response</th><th className="num">Sent</th></tr></thead>
            <tbody>
              {rows.map((d) => (
                <Fragment key={d.id}>
                  <tr className={`clickable ${expanded === d.id ? "expanded" : ""}`} onClick={() => setExpanded(expanded === d.id ? null : d.id)}>
                    <td className="mono small">{d.eventType}</td>
                    <td><Status value={d.status} />{d.attempts > 1 && <span className="muted small"> · {d.attempts} attempts</span>}</td>
                    <td className="hide-sm mono small">{d.responseStatus ?? (d.error ? "error" : "—")}</td>
                    <td className="when num">{timeAgo(d.lastAttemptAt ?? d.createdAt)}</td>
                  </tr>
                  {expanded === d.id && (
                    <tr><td colSpan={4} style={{ padding: 0 }}>
                      <div className="log-body">
                        <div><h3>Payload</h3><pre className="code">{JSON.stringify(d.payload, null, 2)}</pre></div>
                        <div>
                          <h3>Response {d.responseStatus ? `(${d.responseStatus})` : ""}</h3>
                          <pre className="code">{d.error ?? d.responseBody ?? "No response body."}</pre>
                          <div className="row" style={{ marginTop: 10 }}>
                            <span className="muted small">Created {dateTime(d.createdAt)}</span>
                            {canManage && d.status === "failed" && <button className="btn sm" style={{ marginLeft: "auto" }} onClick={() => void run(() => api(`/webhook-deliveries/${d.id}/retry`, { body: {} }), "Retry queued")}>Retry now</button>}
                          </div>
                        </div>
                      </div>
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table></div>
        )}
        {deliveries.hasNextPage && <div className="load-more"><button className="btn" disabled={deliveries.isFetchingNextPage} onClick={() => void deliveries.fetchNextPage()}>Load more</button></div>}
      </Panel>

      <div className="stack">
        <Panel title="Endpoint">
          <div className="stack" style={{ gap: 12 }}>
            <CopyValue value={hook.endpoint} wrap />
            <div className="chips">{hook.events.map((e) => <span key={e} className="tag">{e}</span>)}</div>
            {canManage && (
              <>
                <div>
                  <div className="small muted" style={{ marginBottom: 6 }}>Signing secret</div>
                  {secret ? <CopyValue value={secret} wrap /> : <button className="btn sm" onClick={() => void api<{ signingSecret: string }>(`/webhooks/${hook.id}/secret`).then((r) => setSecret(r.signingSecret)).catch((e: unknown) => toast(errorMessage(e), "bad"))}><Eye />Reveal</button>}
                </div>
                <div className="row" style={{ flexWrap: "wrap" }}>
                  <button className="btn sm" onClick={() => void run(() => api(`/webhooks/${hook.id}/test`, { body: {} }), "Test event sent")}><Send />Send test event</button>
                  <button className="btn sm" onClick={() => setEditing(true)}>Edit</button>
                  <button className="btn sm" onClick={() => void run(() => api(`/webhooks/${hook.id}`, { method: "PATCH", body: { status: hook.status === "enabled" ? "disabled" : "enabled" } }), hook.status === "enabled" ? "Endpoint disabled" : "Endpoint enabled")}>{hook.status === "enabled" ? "Disable" : "Enable"}</button>
                  <ConfirmButton className="btn sm danger" confirm="Delete this endpoint? Pending deliveries are dropped." onConfirm={async () => {
                    await api(`/webhooks/${hook.id}`, { method: "DELETE" });
                    await queryClient.invalidateQueries({ queryKey: pk("webhooks") });
                    toast("Endpoint deleted");
                  }}>Delete</ConfirmButton>
                </div>
              </>
            )}
          </div>
        </Panel>
      </div>
      <WebhookForm open={editing} onClose={() => setEditing(false)} hook={hook} />
    </div>
  );
}

function WebhookForm({ open, onClose, hook }: { open: boolean; onClose: () => void; hook?: WebhookRow }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [events, setEvents] = useState<Set<string>>(() => new Set(hook?.events ?? ["email.delivered", "email.bounced", "email.complained", "email.failed"]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  function close() {
    setSecret(null);
    setError(null);
    setBusy(false);
    if (!hook) setEvents(new Set(["email.delivered", "email.bounced", "email.complained", "email.failed"]));
    onClose();
  }

  function toggle(event: string, on: boolean) {
    setEvents((current) => {
      const next = new Set(current);
      if (on) next.add(event);
      else next.delete(event);
      return next;
    });
  }

  async function submit(formEvent: FormEvent<HTMLFormElement>) {
    formEvent.preventDefault();
    const endpoint = String(new FormData(formEvent.currentTarget).get("endpoint"));
    setBusy(true);
    setError(null);
    try {
      if (hook) {
        await api(`/webhooks/${hook.id}`, { method: "PATCH", body: { endpoint, events: [...events] } });
        toast("Endpoint updated");
        await queryClient.invalidateQueries({ queryKey: pk("webhooks") });
        close();
      } else {
        const result = await api<{ id: string; signingSecret: string }>("/webhooks", { body: { endpoint, events: [...events] } });
        await queryClient.invalidateQueries({ queryKey: pk("webhooks") });
        setSecret(result.signingSecret);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const all = [...EMAIL_EVENTS, ...DOMAIN_EVENTS];

  return (
    <Modal open={open} onClose={close} title={secret ? "Endpoint added" : hook ? "Edit endpoint" : "Add endpoint"} wide>
      {secret ? (
        <>
          <div className="secret-reveal">
            <p>Use this signing secret to verify requests, exactly as with Resend (<code>resend.webhooks.verify</code> or the <code>svix</code> package). You can reveal it again later.</p>
            <CopyValue value={secret} wrap />
          </div>
          <div className="form-actions"><button className="btn primary" onClick={close}>Done</button></div>
        </>
      ) : (
        <form onSubmit={submit}>
          <Field label="Endpoint URL" hint="Must be HTTPS and publicly reachable."><input className="input mono" name="endpoint" type="url" defaultValue={hook?.endpoint} placeholder="https://example.com/webhooks/email" required autoFocus /></Field>
          <div className="field">
            <span className="row between">
              Events
              <span className="row" style={{ gap: 4 }}>
                <button type="button" className="btn ghost sm" onClick={() => setEvents(new Set(all))}>All</button>
                <button type="button" className="btn ghost sm" onClick={() => setEvents(new Set())}>None</button>
              </span>
            </span>
            <div className="event-picker">
              <div className="event-group">Email</div>
              {EMAIL_EVENTS.map((e) => <label key={e} className="check"><input type="checkbox" checked={events.has(e)} onChange={(x) => toggle(e, x.target.checked)} /><span>{e}</span></label>)}
              <div className="event-group">Domain</div>
              {DOMAIN_EVENTS.map((e) => <label key={e} className="check"><input type="checkbox" checked={events.has(e)} onChange={(x) => toggle(e, x.target.checked)} /><span>{e}</span></label>)}
            </div>
          </div>
          {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
          <div className="form-actions">
            <button type="button" className="btn" onClick={close}>Cancel</button>
            <button className="btn primary" disabled={busy || events.size === 0}>{busy ? "Saving…" : hook ? "Save changes" : "Add endpoint"}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}
