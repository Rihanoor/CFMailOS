import { useQueryClient } from "@tanstack/react-query";
import { Plus, Search, ShieldOff } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api } from "../api";
import { pk, useCan } from "../app";
import { ConfirmButton, Empty, ErrorNotice, errorMessage, Field, Loading, Modal, Notice, PageHead, timeAgo, useToast } from "../ui";
import { useInfiniteList } from "./emails";

interface Suppression { id: string; email: string; origin: "bounce" | "complaint" | "manual"; sourceId: string | null; createdAt: string }

const ORIGIN: Record<Suppression["origin"], string> = { bounce: "Hard bounce", complaint: "Spam complaint", manual: "Added manually" };

export function SuppressionsPage() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const canManage = useCan("owner", "admin", "developer");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const list = useInfiniteList<Suppression>(pk("suppressions"), "/suppressions", { q: search });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <div className="page">
      <PageHead
        title="Suppressions"
        description="Addresses CFMailOS won't send to. Hard bounces and spam complaints are added automatically to protect your sending reputation."
        actions={canManage && <button className="btn" onClick={() => setAdding(true)}><Plus />Add address</button>}
      />
      <form className="toolbar" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
        <div className="search"><Search aria-hidden /><input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search email address" aria-label="Search suppressions" /></div>
      </form>
      <section className="panel">
        {list.isPending ? <Loading /> : list.error ? <div className="panel-body"><ErrorNotice error={list.error} /></div> : rows.length === 0 ? (
          <Empty icon={<ShieldOff />} title={search ? "No matches" : "No suppressed addresses"}>{search ? "Try a different search." : "Good news: nothing has bounced or complained."}</Empty>
        ) : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Email</th><th>Reason</th><th className="num">Added</th><th /></tr></thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id}>
                  <td className="mono small">{s.email}</td>
                  <td className="small">{ORIGIN[s.origin]}</td>
                  <td className="when num">{timeAgo(s.createdAt)}</td>
                  <td className="num">
                    {canManage && <ConfirmButton className="btn ghost sm" confirm={`Remove ${s.email}? CFMailOS will send to it again. If it bounced, sending again can hurt your reputation.`} onConfirm={async () => {
                      await api(`/suppressions/${s.id}`, { method: "DELETE" });
                      await queryClient.invalidateQueries({ queryKey: pk("suppressions") });
                      toast("Address removed");
                    }}>Remove</ConfirmButton>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {list.hasNextPage && <div className="load-more"><button className="btn" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Load more</button></div>}
      </section>
      <AddSuppression open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

function AddSuppression({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/suppressions", { body: { email: new FormData(event.currentTarget).get("email") } });
      await queryClient.invalidateQueries({ queryKey: pk("suppressions") });
      toast("Address suppressed");
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={() => { setError(null); onClose(); }} title="Suppress an address" description="Emails to this address are skipped and reported as suppressed.">
      <form onSubmit={submit}>
        <Field label="Email"><input className="input" name="email" type="email" required autoFocus /></Field>
        {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? "Adding…" : "Suppress address"}</button>
        </div>
      </form>
    </Modal>
  );
}
