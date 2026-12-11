import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Download, Inbox, Paperclip, Search } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, projectUrl } from "../api";
import { pk } from "../app";
import { bytes, dateTime, Empty, ErrorNotice, Loading, Notice, PageHead, Panel, timeAgo } from "../ui";
import { useInfiniteList } from "./emails";

interface ReceivedSummary { id: string; from: string; receivedFor: string; subject: string; snippet: string; attachmentCount: number; createdAt: string }

interface ReceivedDetail {
  id: string;
  from: string;
  envelopeFrom: string;
  receivedFor: string;
  to: string[];
  cc: string[];
  replyTo: string[];
  subject: string;
  messageId: string | null;
  headers: Record<string, string>;
  attachments: { id: string; filename: string | null; content_type: string; size: number; content_id: string | null }[];
  forwardedTo: string[];
  size: number;
  hasHtml: boolean;
  text: string | null;
  contentAvailable: boolean;
  createdAt: string;
}

export function ReceivedPage() {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const list = useInfiniteList<ReceivedSummary>(pk("received"), "/received", { q: search });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <div className="page">
      <PageHead title="Received" description="Mail delivered to your receiving domains. Each message also fires an email.received webhook." />
      <form className="toolbar" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
        <div className="search"><Search aria-hidden /><input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search sender, recipient or subject" aria-label="Search received email" /></div>
      </form>
      <section className="panel">
        {list.isPending ? <Loading /> : list.error ? <div className="panel-body"><ErrorNotice error={list.error} /></div> : rows.length === 0 ? (
          <Empty icon={<Inbox />} title={search ? "No matches" : "Nothing received yet"}>
            {search ? "Try a different search." : <>Turn on receiving for a domain in <Link to="/domains">Domains</Link>. Incoming mail lands here.</>}
          </Empty>
        ) : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>From</th><th>Subject</th><th>To</th><th className="num">Received</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="clickable" onClick={() => navigate(`/received/${r.id}`)}>
                  <td><div className="cell-main">{r.from}</div></td>
                  <td><div className="cell-main">{r.subject || "(no subject)"} {r.attachmentCount > 0 && <Paperclip className="inline-icon" aria-label={`${r.attachmentCount} attachments`} />}</div><div className="cell-sub">{r.snippet}</div></td>
                  <td className="mono small">{r.receivedFor}</td>
                  <td className="when num">{timeAgo(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {list.hasNextPage && <div className="load-more"><button className="btn" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? "Loading…" : "Load more"}</button></div>}
      </section>
    </div>
  );
}

export function ReceivedDetailPage() {
  const { id } = useParams();
  const query = useQuery({ queryKey: pk("received", id), queryFn: () => api<ReceivedDetail>(`/received/${id}`) });
  const [tab, setTab] = useState<"html" | "text" | "headers">("html");
  const [images, setImages] = useState(false);

  if (query.isPending) return <Loading />;
  if (query.error) return <div className="page"><ErrorNotice error={query.error} /></div>;
  const email = query.data;
  const activeTab = !email.hasHtml && tab === "html" ? "text" : tab;

  return (
    <div className="page">
      <Link to="/received" className="back"><ArrowLeft />Received</Link>
      <PageHead
        title={email.subject || "(no subject)"}
        description={<>From <span className="mono">{email.from}</span> to <span className="mono">{email.receivedFor}</span> · {dateTime(email.createdAt)}</>}
        actions={email.contentAvailable && <a className="btn" href={projectUrl(`/received/${email.id}/raw`)}><Download />Download .eml</a>}
      />
      {!email.contentAvailable && <Notice tone="warn">The message body was removed by this project's retention policy. Metadata is still available.</Notice>}

      <div className="split">
        <section className="panel">
          <div className="tabs" role="tablist">
            {email.hasHtml && <button role="tab" aria-selected={activeTab === "html"} className={activeTab === "html" ? "active" : ""} onClick={() => setTab("html")}>HTML</button>}
            <button role="tab" aria-selected={activeTab === "text"} className={activeTab === "text" ? "active" : ""} onClick={() => setTab("text")}>Plain text</button>
            <button role="tab" aria-selected={activeTab === "headers"} className={activeTab === "headers" ? "active" : ""} onClick={() => setTab("headers")}>Headers</button>
            {activeTab === "html" && (
              <label className="check inline" style={{ marginLeft: "auto" }}>
                <input type="checkbox" checked={images} onChange={(e) => setImages(e.target.checked)} />
                <span>Load remote images</span>
              </label>
            )}
          </div>
          {activeTab === "html" && <iframe className="preview-frame" title="Email content" sandbox="" src={projectUrl(`/received/${email.id}/preview`, images ? { images: "1" } : {})} />}
          {activeTab === "text" && <pre className="code body-text">{email.text ?? "No plain-text part."}</pre>}
          {activeTab === "headers" && (
            <div className="table-wrap"><table className="records"><tbody>
              {Object.entries(email.headers).map(([name, value]) => <tr key={name}><td className="mono small" style={{ whiteSpace: "nowrap" }}>{name}</td><td className="value">{value}</td></tr>)}
            </tbody></table></div>
          )}
        </section>

        <div className="stack">
          <Panel title="Details">
            <dl className="kv">
              <dt>From</dt><dd className="mono">{email.from}</dd>
              <dt>Envelope sender</dt><dd className="mono">{email.envelopeFrom || "—"}</dd>
              <dt>Delivered to</dt><dd className="mono">{email.receivedFor}</dd>
              {email.to.length > 0 && <><dt>To</dt><dd className="mono">{email.to.join(", ")}</dd></>}
              {email.cc.length > 0 && <><dt>Cc</dt><dd className="mono">{email.cc.join(", ")}</dd></>}
              {email.replyTo.length > 0 && <><dt>Reply-To</dt><dd className="mono">{email.replyTo.join(", ")}</dd></>}
              <dt>Size</dt><dd>{bytes(email.size)}</dd>
              <dt>Forwarded to</dt><dd className="mono">{email.forwardedTo.join(", ") || "—"}</dd>
              <dt>Email ID</dt><dd className="mono">{email.id}</dd>
              {email.messageId && <><dt>Message-ID</dt><dd className="mono">{email.messageId}</dd></>}
            </dl>
          </Panel>
          <Panel title="Attachments" description={email.attachments.length ? undefined : "None"}>
            {email.attachments.length > 0 && (
              <div className="stack" style={{ gap: 8 }}>
                {email.attachments.map((a) => (
                  <a key={a.id} className="row between attachment" href={email.contentAvailable ? projectUrl(`/received/${email.id}/attachments/${a.id}`) : undefined}>
                    <span className="row"><Paperclip className="inline-icon" aria-hidden /><span>{a.filename ?? "attachment"}</span></span>
                    <span className="muted small">{a.content_type} · {bytes(a.size)}</span>
                  </a>
                ))}
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
