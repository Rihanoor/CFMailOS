import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type Role } from "../api";
import { pk, useCan, useSession } from "../app";
import { ConfirmButton, CopyValue, ErrorNotice, errorMessage, Field, Loading, Modal, Notice, PageHead, timeAgo, useToast } from "../ui";

interface Member { userId: string; email: string; name: string | null; role: Role; lastLoginAt: string | null; createdAt: string }

const ROLE_TEXT: Record<Role, string> = {
  owner: "Everything, including renaming or deleting the project.",
  admin: "Manage domains, members, keys, webhooks and suppressions.",
  developer: "View everything, send email, create sending-only keys.",
};

export function TeamPage() {
  const { me, role } = useSession();
  const queryClient = useQueryClient();
  const toast = useToast();
  const canManage = useCan("owner", "admin");
  const query = useQuery({ queryKey: pk("members"), queryFn: () => api<{ data: Member[] }>("/members") });
  const [inviting, setInviting] = useState(false);

  async function changeRole(member: Member, next: Role) {
    try {
      await api(`/members/${member.userId}`, { method: "PATCH", body: { role: next } });
      await queryClient.invalidateQueries({ queryKey: pk("members") });
      if (member.userId === me.user.id) await queryClient.invalidateQueries({ queryKey: ["me"] });
      toast(`${member.email} is now ${next}`);
    } catch (error) {
      toast(errorMessage(error), "bad");
    }
  }

  return (
    <div className="page">
      <PageHead
        title="Team"
        description="People with access to this project. Members sign in with a link sent to their email."
        actions={canManage && <button className="btn primary" onClick={() => setInviting(true)}><UserPlus />Invite member</button>}
      />
      <section className="panel">
        {query.isPending ? <Loading /> : query.error ? <div className="panel-body"><ErrorNotice error={query.error} /></div> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Member</th><th>Role</th><th className="hide-sm">Last sign-in</th><th /></tr></thead>
            <tbody>
              {query.data.data.map((m) => {
                const editable = canManage && (role === "owner" || m.role !== "owner");
                return (
                  <tr key={m.userId}>
                    <td><div className="cell-main">{m.name ?? m.email}{m.userId === me.user.id && <span className="muted"> (you)</span>}</div>{m.name && <div className="cell-sub">{m.email}</div>}</td>
                    <td>
                      {editable ? (
                        <select className="select" style={{ width: "auto" }} value={m.role} aria-label={`Role for ${m.email}`} onChange={(e) => void changeRole(m, e.target.value as Role)}>
                          {(role === "owner" ? (["owner", "admin", "developer"] as const) : (["admin", "developer"] as const)).map((r) => <option key={r} value={r}>{r[0]!.toUpperCase() + r.slice(1)}</option>)}
                        </select>
                      ) : <span className="small">{m.role[0]!.toUpperCase() + m.role.slice(1)}</span>}
                    </td>
                    <td className="hide-sm when">{m.lastLoginAt ? timeAgo(m.lastLoginAt) : "Invited, not signed in"}</td>
                    <td className="num">
                      {editable && <ConfirmButton className="btn ghost sm" confirm={m.userId === me.user.id ? "Leave this project?" : `Remove ${m.email} from this project?`} onConfirm={async () => {
                        await api(`/members/${m.userId}`, { method: "DELETE" });
                        if (m.userId === me.user.id) window.location.href = "/";
                        await queryClient.invalidateQueries({ queryKey: pk("members") });
                        toast("Member removed");
                      }}>{m.userId === me.user.id ? "Leave" : "Remove"}</ConfirmButton>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
      </section>
      <Invite open={inviting} onClose={() => setInviting(false)} />
    </div>
  );
}

function Invite({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { role } = useSession();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [selected, setSelected] = useState<Role>("developer");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);

  function close() {
    setLink(null);
    setError(null);
    setSelected("developer");
    onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get("email"));
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ emailed: boolean; inviteLink?: string }>("/members", { body: { email, role: selected } });
      await queryClient.invalidateQueries({ queryKey: pk("members") });
      if (result.emailed) {
        toast(`Invitation emailed to ${email}`);
        close();
      } else {
        setLink(result.inviteLink ?? null);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const roles: Role[] = role === "owner" ? ["owner", "admin", "developer"] : ["admin", "developer"];

  return (
    <Modal open={open} onClose={close} title={link ? "Share the invite link" : "Invite member"} wide>
      {link ? (
        <>
          <Notice tone="warn">The invitation couldn't be emailed (no system sender is set, or this is local development). Send this link yourself. It works once, for 7 days.</Notice>
          <div style={{ marginTop: 14 }}><CopyValue value={link} wrap /></div>
          <div className="form-actions"><button className="btn primary" onClick={close}>Done</button></div>
        </>
      ) : (
        <form onSubmit={submit}>
          <Field label="Email"><input className="input" name="email" type="email" required autoFocus /></Field>
          <div className="field">
            <span>Role</span>
            <div className={`choice-grid ${roles.length === 2 ? "two" : ""}`}>
              {roles.map((r) => (
                <label key={r} className="choice">
                  <input type="radio" name="role" checked={selected === r} onChange={() => setSelected(r)} />
                  <strong>{r[0]!.toUpperCase() + r.slice(1)}</strong><small>{ROLE_TEXT[r]}</small>
                </label>
              ))}
            </div>
          </div>
          {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
          <div className="form-actions">
            <button type="button" className="btn" onClick={close}>Cancel</button>
            <button className="btn primary" disabled={busy}>{busy ? "Inviting…" : "Send invitation"}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}
