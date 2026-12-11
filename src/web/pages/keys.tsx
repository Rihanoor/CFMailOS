import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type Domain } from "../api";
import { pk, useCan } from "../app";
import { ConfirmButton, CopyValue, Empty, ErrorNotice, errorMessage, Field, Loading, Modal, Notice, PageHead, timeAgo, useToast } from "../ui";

interface ApiKey { id: string; name: string; tokenPrefix: string; permission: "full_access" | "sending_access"; domain: string | null; createdBy: string | null; createdAt: string; lastUsedAt: string | null }

export function ApiKeysPage() {
  const query = useQuery({ queryKey: pk("api-keys"), queryFn: () => api<{ data: ApiKey[] }>("/api-keys") });
  const queryClient = useQueryClient();
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const keys = query.data?.data ?? [];

  return (
    <div className="page">
      <PageHead
        title="API keys"
        description="Keys authenticate your apps against the Resend-compatible API. Each key belongs to this project."
        actions={<button className="btn primary" onClick={() => setCreating(true)}><Plus />Create key</button>}
      />
      <section className="panel">
        {query.isPending ? <Loading /> : query.error ? <div className="panel-body"><ErrorNotice error={query.error} /></div> : keys.length === 0 ? (
          <Empty icon={<KeyRound />} title="No API keys" action={<button className="btn primary" onClick={() => setCreating(true)}><Plus />Create key</button>}>
            Create a key, then use it in place of your Resend key.
          </Empty>
        ) : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Name</th><th>Token</th><th>Permission</th><th className="hide-sm">Created by</th><th className="hide-sm">Last used</th><th /></tr></thead>
            <tbody>
              {keys.map((key) => (
                <tr key={key.id}>
                  <td className="cell-main">{key.name}</td>
                  <td className="mono small">{key.tokenPrefix}…</td>
                  <td>{key.permission === "full_access" ? "Full access" : <>Sending only{key.domain && <div className="cell-sub">{key.domain}</div>}</>}</td>
                  <td className="hide-sm small">{key.createdBy ?? "—"}<div className="cell-sub">{timeAgo(key.createdAt)}</div></td>
                  <td className="hide-sm when">{timeAgo(key.lastUsedAt)}</td>
                  <td className="num">
                    <ConfirmButton className="btn ghost sm" confirm={`Delete "${key.name}"? Apps using it stop working immediately.`} onConfirm={async () => {
                      await api(`/api-keys/${key.id}`, { method: "DELETE" });
                      await queryClient.invalidateQueries({ queryKey: pk("api-keys") });
                      toast("Key deleted");
                    }}>Delete</ConfirmButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </section>
      <CreateKey open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

function CreateKey({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const isDeveloper = !useCan("owner", "admin");
  const domains = useQuery({ queryKey: pk("domains"), queryFn: () => api<{ data: Domain[] }>("/domains"), enabled: open });
  const [permission, setPermission] = useState<"full_access" | "sending_access">("sending_access");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);

  function close() {
    setToken(null);
    setError(null);
    setBusy(false);
    setPermission("sending_access");
    onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const domainId = permission === "sending_access" ? String(form.get("domainId") || "") || null : null;
      const result = await api<{ id: string; token: string }>("/api-keys", { body: { name: form.get("name"), permission, domainId } });
      setToken(result.token);
      await queryClient.invalidateQueries({ queryKey: pk("api-keys") });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const sendingDomains = (domains.data?.data ?? []).filter((d) => d.sending.enabled);

  return (
    <Modal open={open} onClose={close} title={token ? "Copy your API key" : "Create API key"}>
      {token ? (
        <>
          <div className="secret-reveal">
            <p>This is the only time the key is shown. Store it in your app's secrets now.</p>
            <CopyValue value={token} wrap />
          </div>
          <div className="form-actions"><button className="btn primary" onClick={close}>Done</button></div>
        </>
      ) : (
        <form onSubmit={submit}>
          <Field label="Name" hint="Where the key is used, such as the app or environment."><input className="input" name="name" placeholder="Production web app" required maxLength={80} autoFocus /></Field>
          <div className="field">
            <span>Permission</span>
            <div className="choice-grid two">
              <label className="choice">
                <input type="radio" name="permission" checked={permission === "full_access"} disabled={isDeveloper} onChange={() => setPermission("full_access")} />
                <strong>Full access</strong><small>Send email and manage domains, keys, webhooks and suppressions.</small>
              </label>
              <label className="choice">
                <input type="radio" name="permission" checked={permission === "sending_access"} onChange={() => setPermission("sending_access")} />
                <strong>Sending only</strong><small>Can only call POST /emails and POST /emails/batch.</small>
              </label>
            </div>
            {isDeveloper && <small>Developers can create sending-only keys.</small>}
          </div>
          {permission === "sending_access" && (
            <Field label="Domain" hint="Optionally limit the key to one sending domain.">
              <select className="select" name="domainId" defaultValue="">
                <option value="">Any domain in this project</option>
                {sendingDomains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </Field>
          )}
          {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
          <div className="form-actions">
            <button type="button" className="btn" onClick={close}>Cancel</button>
            <button className="btn primary" disabled={busy}>{busy ? "Creating…" : "Create key"}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}
