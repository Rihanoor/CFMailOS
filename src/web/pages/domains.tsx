import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Globe, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, ApiError, type Domain } from "../api";
import { pk, useCan } from "../app";
import { ConfirmButton, CopyValue, Empty, ErrorNotice, errorMessage, Field, Loading, Modal, Notice, PageHead, Panel, Status, timeAgo, useToast } from "../ui";

export function DomainsPage() {
  const query = useQuery({ queryKey: pk("domains"), queryFn: () => api<{ data: Domain[] }>("/domains") });
  const [adding, setAdding] = useState(false);
  const canManage = useCan("owner", "admin");
  const domains = query.data?.data ?? [];

  return (
    <div className="page">
      <PageHead
        title="Domains"
        description="Connect a sending domain on Cloudflare. Use a dedicated subdomain to keep your existing mail setup separate. Receiving is optional."
        actions={canManage && <button className="btn primary" onClick={() => setAdding(true)}><Plus />Add domain</button>}
      />
      {query.isPending ? <Loading /> : query.error ? <ErrorNotice error={query.error} /> : domains.length === 0 ? (
        <div className="panel"><Empty icon={<Globe />} title="No domains yet" action={canManage && <button className="btn primary" onClick={() => setAdding(true)}><Plus />Add domain</button>}>
          Add the domain you'll send from. A subdomain such as send.example.com keeps your existing mailbox untouched.
        </Empty></div>
      ) : domains.map((domain) => (
        <Link key={domain.id} to={`/domains/${domain.id}`} className="panel domain-card">
          <div className="domain-card-top">
            <div>
              <div className="domain-name">{domain.name}</div>
              <div className="muted small">Zone {domain.zoneName ?? "not found"} · checked {timeAgo(domain.lastCheckedAt)}</div>
            </div>
            <Status value={domain.status} />
          </div>
          <Health domain={domain} />
        </Link>
      ))}
      <AddDomain open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

function Health({ domain }: { domain: Domain }) {
  const tracking = [domain.openTracking && "Opens", domain.clickTracking && "Clicks"].filter(Boolean).join(" + ");
  return (
    <div className="health">
      <div><span>Sending</span><Status value={domain.sending.enabled ? domain.sending.status : "disabled"} /></div>
      <div><span>Delivery events</span><Status value={domain.sending.enabled ? domain.events.status : "disabled"} /></div>
      <div><span>Receiving</span><Status value={domain.receiving.enabled ? domain.receiving.status : "disabled"} /></div>
      <div><span>Tracking</span><Status value={tracking ? "enabled" : "disabled"} label={tracking || "Off"} /></div>
    </div>
  );
}

type Mode = "send" | "receive" | "both";

function AddDomain({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>("send");
  const [name, setName] = useState("");
  const [addresses, setAddresses] = useState("");
  const [openTracking, setOpenTracking] = useState(false);
  const [clickTracking, setClickTracking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [zoneToCreate, setZoneToCreate] = useState<string | null>(null);
  const [mxConflict, setMxConflict] = useState<string | null>(null);

  function reset() {
    setMode("send"); setName(""); setAddresses(""); setOpenTracking(false); setClickTracking(false);
    setError(null); setZoneToCreate(null); setMxConflict(null); setBusy(false);
  }
  function close() {
    reset();
    onClose();
  }

  async function submit(extra: { createZone?: string; confirm?: boolean } = {}) {
    setBusy(true);
    setError(null);
    try {
      const domain = await api<Domain>("/domains", {
        body: {
          name,
          sending: mode !== "receive",
          receiving: mode !== "send",
          receivingAddresses: addresses.split(/[\s,]+/).filter(Boolean),
          openTracking,
          clickTracking,
          ...(zoneToCreate || extra.createZone ? { createZone: extra.createZone ?? zoneToCreate } : {}),
          ...(extra.confirm || mxConflict ? { confirm: true } : {}),
        },
      });
      await queryClient.invalidateQueries({ queryKey: pk("domains") });
      toast(domain.status === "verified" ? `${domain.name} is ready` : `${domain.name} added`);
      close();
      navigate(`/domains/${domain.id}`);
    } catch (caught) {
      if (caught instanceof ApiError && caught.name === "zone_not_found") setZoneToCreate(String(caught.details?.suggestedZone ?? ""));
      else if (caught instanceof ApiError && caught.name === "mx_conflict") setMxConflict(caught.message);
      else setError(caught as Error);
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void submit();
  }

  return (
    <Modal open={open} onClose={close} title="Connect a domain" description="Start with a sending subdomain on a domain you control in Cloudflare." wide>
      <form onSubmit={onSubmit}>
        <Field label="Domain" hint="Recommended: send.example.com. Use your own domain in place of example.com.">
          <input className="input mono" value={name} onChange={(e) => { setName(e.target.value); setZoneToCreate(null); setMxConflict(null); }} placeholder="send.example.com" required autoFocus />
        </Field>
        <div className="field">
          <span>What should this domain do?</span>
          <div className="choice-grid">
            {([["send", "Send only", "Recommended for receipts, sign-in links, and notifications"], ["receive", "Receive only", "Store incoming mail and call your webhooks"], ["both", "Send and receive", "Both on the same domain"]] as const).map(([value, title, text]) => (
              <label key={value} className="choice">
                <input type="radio" name="mode" value={value} checked={mode === value} onChange={() => setMode(value)} />
                <strong>{title}</strong><small>{text}</small>
              </label>
            ))}
          </div>
        </div>
        {mode !== "send" && (
          <Field label="Receiving addresses" hint="Root domains receive every address automatically. Subdomains need each address listed, because Cloudflare only allows catch-all on the root domain.">
            <input className="input mono" value={addresses} onChange={(e) => setAddresses(e.target.value)} placeholder="support, billing" />
          </Field>
        )}
        {mode !== "receive" && (
          <div className="field">
            <span>Tracking</span>
            <label className="check"><input type="checkbox" checked={openTracking} onChange={(e) => setOpenTracking(e.target.checked)} /><span><strong>Track opens</strong><small>Adds an invisible image to HTML emails.</small></span></label>
            <label className="check"><input type="checkbox" checked={clickTracking} onChange={(e) => setClickTracking(e.target.checked)} /><span><strong>Track clicks</strong><small>Routes links through CFMailOS before redirecting.</small></span></label>
          </div>
        )}

        {zoneToCreate !== null && (
          <div style={{ marginTop: 18 }}>
            <Notice tone="warn">
              <strong>{name} isn't in your Cloudflare account yet.</strong> CFMailOS can add the zone below. You'll then switch the domain's nameservers at your registrar to Cloudflare's.
            </Notice>
            <Field label="Zone to add to Cloudflare"><input className="input mono" value={zoneToCreate} onChange={(e) => setZoneToCreate(e.target.value)} /></Field>
          </div>
        )}
        {mxConflict && (
          <div style={{ marginTop: 18 }}>
            <Notice tone="warn"><strong>This domain already receives mail elsewhere.</strong> {mxConflict}</Notice>
          </div>
        )}
        {error && <div style={{ marginTop: 18 }}><ErrorNotice error={error} /></div>}

        <div className="form-actions">
          <button type="button" className="btn" onClick={close}>Cancel</button>
          {zoneToCreate !== null ? (
            <button className="btn primary" disabled={busy || !zoneToCreate}>{busy ? "Adding…" : `Add ${zoneToCreate || "zone"} to Cloudflare`}</button>
          ) : mxConflict ? (
            <button className="btn danger solid" disabled={busy}>{busy ? "Adding…" : "Replace MX records and add"}</button>
          ) : (
            <button className="btn primary" disabled={busy}>{busy ? "Setting up…" : "Add domain"}</button>
          )}
        </div>
      </form>
    </Modal>
  );
}

export function DomainDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canManage = useCan("owner", "admin");
  const query = useQuery({ queryKey: pk("domain", id), queryFn: () => api<Domain>(`/domains/${id}`) });
  const [verifying, setVerifying] = useState(false);
  const [confirmNeeded, setConfirmNeeded] = useState(false);

  if (query.isPending) return <Loading />;
  if (query.error) return <div className="page"><ErrorNotice error={query.error} /></div>;
  const domain = query.data;

  async function refresh(updated: Domain) {
    queryClient.setQueryData(pk("domain", id), updated);
    await queryClient.invalidateQueries({ queryKey: pk("domains") });
  }

  async function verify(confirm = false) {
    setVerifying(true);
    try {
      const updated = await api<Domain>(`/domains/${domain.id}/verify`, { body: { confirm } });
      await refresh(updated);
      setConfirmNeeded(Boolean(updated.lastError && /Confirm to/.test(updated.lastError)));
      toast(updated.status === "verified" ? "Everything is set up" : "Checked with Cloudflare");
    } catch (error) {
      toast(errorMessage(error), "bad");
    } finally {
      setVerifying(false);
    }
  }

  const sendingRecords = domain.records.filter((r) => r.record !== "Receiving");
  const receivingRecords = domain.records.filter((r) => r.record === "Receiving");
  const zonePending = domain.zoneStatus && domain.zoneStatus !== "active" && domain.zoneStatus !== "missing";

  return (
    <div className="page">
      <Link to="/domains" className="back"><ArrowLeft />Domains</Link>
      <PageHead
        title={domain.name}
        description={<span className="row"><Status value={domain.status} /><span>Zone <span className="mono">{domain.zoneName ?? "—"}</span> · checked {timeAgo(domain.lastCheckedAt)}</span></span>}
        actions={canManage && (
          <>
            <button className="btn" disabled={verifying} onClick={() => void verify()}><RefreshCw />{verifying ? "Checking…" : "Verify"}</button>
            <ConfirmButton confirm={`Delete ${domain.name}? CFMailOS removes the Cloudflare sending, routing and DNS configuration it created. Configuration that existed before is left alone.`} onConfirm={async () => {
              await api(`/domains/${domain.id}`, { method: "DELETE" });
              await queryClient.invalidateQueries({ queryKey: pk("domains") });
              toast(`${domain.name} deleted`);
              navigate("/domains");
            }}><Trash2 />Delete</ConfirmButton>
          </>
        )}
      />

      {zonePending && (
        <Notice tone="warn">
          <strong>Waiting for Cloudflare to activate {domain.zoneName}.</strong> At your registrar, replace the nameservers with:
          <div className="stack" style={{ gap: 6, margin: "10px 0" }}>{domain.nameservers.map((ns) => <CopyValue key={ns} value={ns} />)}</div>
          Activation usually takes minutes, sometimes hours. Click Verify afterwards.
        </Notice>
      )}
      {domain.lastError && !zonePending && (
        <Notice tone={domain.status === "verified" ? "warn" : "bad"}>
          {domain.lastError}
          {confirmNeeded || /Confirm to/.test(domain.lastError) ? <div style={{ marginTop: 10 }}><button className="btn sm danger solid" disabled={verifying} onClick={() => void verify(true)}>Confirm and replace</button></div> : null}
        </Notice>
      )}

      <section className="panel"><Health domain={domain} /></section>

      {domain.sending.enabled && (
        <Panel title="Sending records" description="Added to your Cloudflare zone automatically. Nothing to copy." flush>
          {sendingRecords.length === 0 ? <div className="empty"><p>Records appear once Cloudflare has onboarded the domain. Click Verify.</p></div> : <Records records={sendingRecords} />}
        </Panel>
      )}
      {domain.receiving.enabled && (
        <Panel title="Receiving records" description={domain.isApex ? "Every address on this domain is delivered to CFMailOS." : `Addresses delivered to CFMailOS: ${domain.receiving.addresses.join(", ") || "none"}`} flush>
          {receivingRecords.length === 0 ? <div className="empty"><p>Receiving isn't active yet. Click Verify.</p></div> : <Records records={receivingRecords} />}
        </Panel>
      )}

      <div className="grid-2" style={{ marginTop: 20 }}>
        <DomainSettings domain={domain} onSaved={refresh} canManage={canManage} />
        {domain.receiving.enabled && <Forwarding domain={domain} canManage={canManage} />}
      </div>
    </div>
  );
}

function Records({ records }: { records: Domain["records"] }) {
  return (
    <div className="table-wrap"><table className="records">
      <thead><tr><th>Purpose</th><th>Type</th><th>Name</th><th>Value</th><th>Status</th></tr></thead>
      <tbody>
        {records.map((r, i) => (
          <tr key={`${r.name}-${r.type}-${i}`}>
            <td>{r.record}</td>
            <td><span className="tag">{r.type}</span></td>
            <td className="value">{r.name}</td>
            <td className="value">{r.priority !== undefined ? `${r.priority} ` : ""}{r.value}</td>
            <td><Status value={r.status} /></td>
          </tr>
        ))}
      </tbody>
    </table></div>
  );
}

function DomainSettings({ domain, onSaved, canManage }: { domain: Domain; onSaved: (d: Domain) => Promise<void>; canManage: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [addresses, setAddresses] = useState(domain.receiving.addresses.map((a) => a.split("@")[0]).join(", "));

  async function save(patch: Record<string, unknown>, confirm = false) {
    setBusy(true);
    try {
      await onSaved(await api<Domain>(`/domains/${domain.id}`, { method: "PATCH", body: { ...patch, ...(confirm ? { confirm } : {}) } }));
      toast("Saved");
    } catch (error) {
      if (error instanceof ApiError && error.name === "mx_conflict" && window.confirm(`${error.message}\n\nReplace the MX records?`)) {
        setBusy(false);
        return save(patch, true);
      }
      toast(errorMessage(error), "bad");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Settings">
      <fieldset disabled={!canManage || busy} style={{ border: 0, padding: 0, margin: 0 }}>
        <label className="check"><input type="checkbox" checked={domain.sending.enabled} onChange={(e) => void save({ sending: e.target.checked })} /><span><strong>Sending</strong><small>Send email from any address @{domain.name}.</small></span></label>
        <label className="check"><input type="checkbox" checked={domain.receiving.enabled} onChange={(e) => void save({ receiving: e.target.checked, receivingAddresses: addresses.split(/[\s,]+/).filter(Boolean) })} /><span><strong>Receiving</strong><small>Store incoming mail and send email.received webhooks.</small></span></label>
        {!domain.isApex && (
          <Field label="Receiving addresses" hint="Subdomains receive only the addresses listed here.">
            <div className="row"><input className="input mono" value={addresses} onChange={(e) => setAddresses(e.target.value)} placeholder="support, billing" /><button type="button" className="btn" onClick={() => void save({ receivingAddresses: addresses.split(/[\s,]+/).filter(Boolean) })}>Save</button></div>
          </Field>
        )}
        <label className="check"><input type="checkbox" checked={domain.openTracking} onChange={(e) => void save({ openTracking: e.target.checked })} /><span><strong>Open tracking</strong><small>Applies to emails sent after the change.</small></span></label>
        <label className="check"><input type="checkbox" checked={domain.clickTracking} onChange={(e) => void save({ clickTracking: e.target.checked })} /><span><strong>Click tracking</strong><small>Applies to emails sent after the change.</small></span></label>
      </fieldset>
    </Panel>
  );
}

interface Rule { id: string; match: string; destination: string; enabled: boolean; destinationVerified: boolean | null }

function Forwarding({ domain, canManage }: { domain: Domain; canManage: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: pk("forwarding", domain.id), queryFn: () => api<{ data: Rule[] }>(`/domains/${domain.id}/forwarding`) });
  const [busy, setBusy] = useState(false);

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setBusy(true);
    try {
      const result = await api<{ destinationVerified: boolean }>(`/domains/${domain.id}/forwarding`, { body: { match: form.get("match"), destination: form.get("destination") } });
      toast(result.destinationVerified ? "Forwarding added" : "Forwarding added. Cloudflare emailed the destination a verification link.");
      formElement.reset();
      await queryClient.invalidateQueries({ queryKey: pk("forwarding", domain.id) });
    } catch (error) {
      toast(errorMessage(error), "bad");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Forwarding" description="Also forward received mail to another inbox. Mail is stored either way.">
      {query.isPending ? <Loading /> : (query.data?.data.length ?? 0) === 0 ? <p className="muted" style={{ marginTop: 0 }}>No forwarding rules.</p> : (
        <div className="stack" style={{ gap: 8, marginBottom: 16 }}>
          {query.data!.data.map((rule) => (
            <div key={rule.id} className="row between">
              <div className="small"><span className="mono">{rule.match === "*" ? `*@${domain.name}` : `${rule.match}@${domain.name}`}</span> → <span className="mono">{rule.destination}</span> {rule.destinationVerified === false && <Status value="pending" label="Awaiting verification" />}</div>
              {canManage && <ConfirmButton className="btn ghost sm" confirm="Remove this forwarding rule?" onConfirm={async () => { await api(`/forwarding/${rule.id}`, { method: "DELETE" }); await queryClient.invalidateQueries({ queryKey: pk("forwarding", domain.id) }); }}>Remove</ConfirmButton>}
            </div>
          ))}
        </div>
      )}
      {canManage && (
        <form onSubmit={add} className="inline-form">
          <Field label="Address"><input className="input mono" name="match" placeholder={domain.isApex ? "support or *" : domain.receiving.addresses[0]?.split("@")[0] ?? "support"} required /></Field>
          <Field label="Forward to"><input className="input" name="destination" type="email" placeholder="you@gmail.com" required /></Field>
          <button className="btn" disabled={busy}>Add</button>
        </form>
      )}
    </Panel>
  );
}
