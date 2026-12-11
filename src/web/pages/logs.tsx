import { Activity } from "lucide-react";
import { Fragment, useState } from "react";
import { pk } from "../app";
import { dateTime, Empty, ErrorNotice, Loading, PageHead, timeAgo } from "../ui";
import { useInfiniteList } from "./emails";

interface LogRow { id: string; method: string; path: string; statusCode: number; durationMs: number; userAgent: string | null; apiKeyName: string | null; requestBody: string | null; responseBody: string | null; createdAt: string }

export function LogsPage() {
  const [status, setStatus] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const list = useInfiniteList<LogRow>(pk("logs"), "/logs", { status });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <div className="page">
      <PageHead title="Logs" description="Every request made with this project's API keys. Attachment content and secrets are redacted." />
      <div className="toolbar">
        <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
          <option value="">All requests</option>
          <option value="success">Succeeded</option>
          <option value="error">Failed</option>
        </select>
      </div>
      <section className="panel">
        {list.isPending ? <Loading /> : list.error ? <div className="panel-body"><ErrorNotice error={list.error} /></div> : rows.length === 0 ? (
          <Empty icon={<Activity />} title="No requests yet">Requests made with your API keys appear here.</Empty>
        ) : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Status</th><th>Request</th><th className="hide-sm">API key</th><th className="hide-sm num">Duration</th><th className="num">When</th></tr></thead>
            <tbody>
              {rows.map((log) => (
                <Fragment key={log.id}>
                  <tr className={`clickable ${expanded === log.id ? "expanded" : ""}`} onClick={() => setExpanded(expanded === log.id ? null : log.id)}>
                    <td><span className={`status ${log.statusCode < 400 ? "ok" : log.statusCode < 500 ? "warn" : "bad"}`}>{log.statusCode}</span></td>
                    <td className="mono small"><strong>{log.method}</strong> {log.path}</td>
                    <td className="hide-sm small">{log.apiKeyName ?? "—"}</td>
                    <td className="hide-sm num small">{log.durationMs} ms</td>
                    <td className="when num" title={dateTime(log.createdAt)}>{timeAgo(log.createdAt)}</td>
                  </tr>
                  {expanded === log.id && (
                    <tr><td colSpan={5} style={{ padding: 0 }}>
                      <div className="log-body">
                        <div><h3>Request body</h3><pre className="code">{pretty(log.requestBody) ?? "No body."}</pre></div>
                        <div><h3>Response body</h3><pre className="code">{pretty(log.responseBody) ?? "No body."}</pre></div>
                      </div>
                      {log.userAgent && <p className="muted small" style={{ padding: "0 16px 14px", margin: 0 }}>User agent: <span className="mono">{log.userAgent}</span></p>}
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table></div>
        )}
        {list.hasNextPage && <div className="load-more"><button className="btn" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? "Loading…" : "Load more"}</button></div>}
      </section>
    </div>
  );
}

function pretty(body: string | null): string | null {
  if (!body) return null;
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}
