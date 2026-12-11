import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Plus, XCircle } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api } from "../api";
import { useCan, useSession } from "../app";
import { ConfirmButton, ErrorNotice, errorMessage, Field, Loading, Modal, Notice, PageHead, Panel, useToast } from "../ui";

interface Instance { systemSender: string | null; verifiedDomains: string[]; cloudflareConfigured: boolean; appUrl: string; apiUrl: string; workerName: string; eventsQueue: string }
interface Check { name: string; permission: string; ok: boolean; message?: string }

export function SettingsPage() {
  const { me, project } = useSession();
  const isOwner = useCan("owner");

  return (
    <div className="page">
      {project && <PageHead title="Settings" description={`Settings for ${project.name}${me.user.isAdmin ? " and this CFMailOS instance" : ""}.`} />}
      <div className="stack">
        {project && <ProjectSettings editable={isOwner} />}
        <Profile />
        {me.user.isAdmin && <InstanceSettings />}
      </div>
    </div>
  );
}

function ProjectSettings({ editable }: { editable: boolean }) {
  const { project } = useSession();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!project) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      await api("/project", { method: "PATCH", body: { name: form.get("name"), retentionDays: Number(form.get("retentionDays")) } });
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      toast("Project saved");
    } catch (error) {
      toast(errorMessage(error), "bad");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Project">
      <form onSubmit={submit}>
        <fieldset disabled={!editable || busy} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="grid-2">
            <Field label="Name"><input className="input" name="name" defaultValue={project.name} required maxLength={60} /></Field>
            <Field label="Keep email content for" hint="Sent and received email bodies, attachments and logs are deleted after this many days.">
              <select className="select" name="retentionDays" defaultValue={String(project.retentionDays)}>
                {[1, 3, 7, 14, 30, 60, 90, 180, 365].map((d) => <option key={d} value={d}>{d} day{d === 1 ? "" : "s"}</option>)}
                {![1, 3, 7, 14, 30, 60, 90, 180, 365].includes(project.retentionDays) && <option value={project.retentionDays}>{project.retentionDays} days</option>}
              </select>
            </Field>
          </div>
          {editable && (
            <div className="form-actions" style={{ justifyContent: "space-between" }}>
              <ConfirmButton confirm={`Delete ${project.name}? Its emails, keys, webhooks and members are removed. Remove its domains first.`} onConfirm={async () => {
                await api("/project", { method: "DELETE" });
                window.location.href = "/";
              }}>Delete project</ConfirmButton>
              <button className="btn primary">{busy ? "Saving…" : "Save project"}</button>
            </div>
          )}
        </fieldset>
        {!editable && <p className="muted small" style={{ marginBottom: 0 }}>Only project owners can change these settings.</p>}
      </form>
    </Panel>
  );
}

function Profile() {
  const { me } = useSession();
  const queryClient = useQueryClient();
  const toast = useToast();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      await api("/me", { method: "PATCH", body: { name: new FormData(event.currentTarget).get("name") } });
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      toast("Profile saved");
    } catch (error) {
      toast(errorMessage(error), "bad");
    }
  }
  return (
    <Panel title="Your profile" description={me.user.email}>
      <form onSubmit={submit} className="row" style={{ alignItems: "flex-end" }}>
        <Field label="Display name"><input className="input" name="name" defaultValue={me.user.name ?? ""} maxLength={80} /></Field>
        <button className="btn" style={{ marginBottom: 1 }}>Save</button>
      </form>
    </Panel>
  );
}

function InstanceSettings() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const query = useQuery({ queryKey: ["instance"], queryFn: () => api<Instance>("/instance") });
  const [creating, setCreating] = useState(false);
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<unknown>(null);

  if (query.isPending) return <Loading />;
  if (query.error) return <ErrorNotice error={query.error} />;
  const instance = query.data;

  async function saveSender(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("systemSender") ?? "").trim();
    try {
      await api("/instance", { method: "PUT", body: { systemSender: value || null } });
      await queryClient.invalidateQueries({ queryKey: ["instance"] });
      toast("Sender saved");
    } catch (error) {
      toast(errorMessage(error), "bad");
    }
  }

  async function runCheck() {
    setChecking(true);
    setCheckError(null);
    try {
      setChecks((await api<{ checks: Check[] }>("/instance/cloudflare-check")).checks);
    } catch (error) {
      setCheckError(error);
      setChecks(null);
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <Panel title="Sign-in and invitation emails" description="Instance-wide. The sender must use a verified sending domain from any project.">
        <form onSubmit={saveSender}>
          <Field label="Sender" hint={instance.verifiedDomains.length ? `Verified domains: ${instance.verifiedDomains.join(", ")}` : "Verify a sending domain first."}>
            <input className="input" name="systemSender" defaultValue={instance.systemSender ?? ""} placeholder={`CFMailOS <login@${instance.verifiedDomains[0] ?? "send.example.com"}>`} />
          </Field>
          <div className="form-actions">
            {instance.systemSender && <button type="button" className="btn" onClick={() => void api("/instance/test-email", { body: {} }).then(() => toast("Test email sent to you")).catch((e: unknown) => toast(errorMessage(e), "bad"))}>Send test email</button>}
            <button className="btn primary">Save sender</button>
          </div>
        </form>
      </Panel>

      <Panel title="Cloudflare connection" description="Checks that the API token has every permission CFMailOS needs." actions={<button className="btn sm" disabled={checking || !instance.cloudflareConfigured} onClick={() => void runCheck()}>{checking ? "Checking…" : "Run check"}</button>}>
        {!instance.cloudflareConfigured ? (
          <Notice tone="warn">Set the <code>CLOUDFLARE_ACCOUNT_ID</code> and <code>CLOUDFLARE_API_TOKEN</code> secrets on the Worker to manage domains.</Notice>
        ) : checkError ? <ErrorNotice error={checkError} /> : checks ? (
          <ul className="check-list">
            {checks.map((c) => (
              <li key={c.name} className={c.ok ? "ok" : "bad"}>
                {c.ok ? <CheckCircle2 aria-label="Passed" /> : <XCircle aria-label="Failed" />}
                <div>
                  <div>{c.name}</div>
                  <div className="muted small">{c.permission !== "—" && <>Token permission: <span className="mono">{c.permission}</span>{c.message ? " · " : ""}</>}{c.message}</div>
                </div>
              </li>
            ))}
          </ul>
        ) : <p className="muted" style={{ margin: 0 }}>Run the check after creating or changing the API token.</p>}
        <dl className="kv" style={{ marginTop: 18 }}>
          <dt>Dashboard URL</dt><dd className="mono">{instance.appUrl}</dd>
          <dt>API base URL</dt><dd className="mono">{instance.apiUrl}</dd>
          <dt>Worker</dt><dd className="mono">{instance.workerName}</dd>
          <dt>Events queue</dt><dd className="mono">{instance.eventsQueue}</dd>
        </dl>
      </Panel>

      <Panel title="Projects" description="Each project has its own domains, keys, webhooks and team." actions={<button className="btn sm" onClick={() => setCreating(true)}><Plus />New project</button>}>
        <p className="muted" style={{ margin: 0 }}>As an instance admin you can open every project from the project switcher.</p>
      </Panel>
      <CreateProject open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

function CreateProject({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { switchProject } = useSession();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { id } = await api<{ id: string }>("/projects", { body: { name: new FormData(event.currentTarget).get("name") } });
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      onClose();
      switchProject(id);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={open} onClose={onClose} title="New project">
      <form onSubmit={submit}>
        <Field label="Name" hint="Usually one project per app or product."><input className="input" name="name" required maxLength={60} autoFocus /></Field>
        {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? "Creating…" : "Create project"}</button>
        </div>
      </form>
    </Modal>
  );
}
