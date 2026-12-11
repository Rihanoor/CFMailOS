import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Check, Globe, KeyRound, Send } from "lucide-react";
import { Link, useNavigate } from "react-router";
import { api, type Domain, type EmailSummary } from "../api";
import { pk, useCan, useSession } from "../app";
import { ErrorNotice, Loading, PageHead, Panel, Status, timeAgo } from "../ui";

interface Overview {
  statuses: Record<string, number>;
  daily: { day: string; count: number }[];
  domains: { id: string; name: string; status: string }[];
  receivedCount: number;
  recent: EmailSummary[];
}

export function OverviewPage() {
  const { project } = useSession();
  const navigate = useNavigate();
  const query = useQuery({ queryKey: pk("overview"), queryFn: () => api<Overview>("/overview"), refetchInterval: 30_000 });
  if (query.isPending) return <Loading />;
  if (query.error) return <ErrorNotice error={query.error} />;
  const data = query.data;
  const total = Object.values(data.statuses).reduce((a, b) => a + b, 0);
  const delivered = (data.statuses.delivered ?? 0) + (data.statuses.opened ?? 0) + (data.statuses.clicked ?? 0);
  const problems = (data.statuses.bounced ?? 0) + (data.statuses.complained ?? 0) + (data.statuses.failed ?? 0);
  const days = lastDays(14).map((day) => ({ day, count: data.daily.find((d) => d.day === day)?.count ?? 0 }));
  const max = Math.max(1, ...days.map((d) => d.count));
  const verified = data.domains.filter((d) => d.status === "verified").length;

  return (
    <div className="page">
      <PageHead title={project?.name ?? "Overview"} description="Transactional email on your Cloudflare account." />
      {data.recent.length === 0 && <GettingStarted />}
      <section className="panel">
        <div className="stats">
          <div><span>Outbound · 14 days</span><strong>{total.toLocaleString()}</strong></div>
          <div><span>Delivered</span><strong>{total ? `${Math.round((delivered / total) * 100)}%` : "—"}</strong></div>
          <div><span>Bounced, complained or failed</span><strong>{problems.toLocaleString()}</strong></div>
          <div><span>Emails received</span><strong>{data.receivedCount.toLocaleString()}</strong></div>
        </div>
        <div className="bars" role="img" aria-label="Emails sent per day over the last 14 days">
          {days.map((d) => <div key={d.day} className={d.count ? "" : "zero"} style={{ height: `${Math.max(2, (d.count / max) * 100)}%` }} title={`${d.day}: ${d.count}`} />)}
        </div>
        <div className="bars-axis"><span>{shortDate(days[0]!.day)}</span><span>Today</span></div>
      </section>

      <div className="split" style={{ marginTop: 20 }}>
        <Panel title="Recent emails" actions={<Link className="btn ghost sm" to="/emails">View all <ArrowRight /></Link>} flush>
          {data.recent.length === 0 ? <div className="empty"><p>Emails you send appear here.</p></div> : (
            <div className="table-wrap"><table className="table"><tbody>
              {data.recent.map((email) => (
                <tr key={email.id} className="clickable" onClick={() => navigate(`/emails/${email.id}`)}>
                  <td><div className="cell-main">{email.to.join(", ")}</div><div className="cell-sub">{email.subject}</div></td>
                  <td><Status value={email.lastEvent} compact /></td>
                  <td className="when num">{timeAgo(email.createdAt)}</td>
                </tr>
              ))}
            </tbody></table></div>
          )}
        </Panel>
        <Panel title="Domains" description={`${verified} of ${data.domains.length} verified`} actions={<Link className="btn ghost sm" to="/domains">Manage</Link>} flush>
          {data.domains.length === 0 ? <div className="empty"><p>No domains yet.</p></div> : (
            <table className="table"><tbody>
              {data.domains.map((d) => (
                <tr key={d.id} className="clickable" onClick={() => navigate(`/domains/${d.id}`)}>
                  <td className="mono">{d.name}</td>
                  <td className="num"><Status value={d.status} /></td>
                </tr>
              ))}
            </tbody></table>
          )}
        </Panel>
      </div>
    </div>
  );
}

function GettingStarted() {
  const canManage = useCan("owner", "admin");
  const domains = useQuery({ queryKey: pk("domains"), queryFn: () => api<{ data: Domain[] }>("/domains") });
  const keys = useQuery({ queryKey: pk("api-keys"), queryFn: () => api<{ data: { permission: string; domain: string | null }[] }>("/api-keys") });
  const senders = (domains.data?.data ?? []).filter((d) => d.sending.enabled);
  const verified = senders.filter((d) => d.sending.status === "verified");
  const keyReady = keys.data?.data.some((k) => k.permission === "sending_access" && (!k.domain || verified.some((d) => d.name === k.domain)));
  const stage = !verified.length ? 0 : !keyReady ? 1 : 2;
  const waiting = domains.isPending || keys.isPending || !!domains.error || !!keys.error;
  const steps = [
    { icon: Globe, title: "Connect a sending domain", text: senders.length && !verified.length ? "Check Cloudflare verification before sending." : "Use a dedicated subdomain like send.example.com.", to: "/domains", action: senders.length ? "Check domains" : "Connect domain" },
    { icon: KeyRound, title: "Create a sending-only key", text: "Give your app permission to send, not manage the project.", to: "/api-keys", action: "Create key" },
    { icon: Send, title: "Send your first email", text: "Keep the Resend SDK. Change the API base URL and key.", to: "/docs", action: "Open quickstart" },
  ];
  return (
    <section className="launch" aria-labelledby="launch-title">
      <div className="launch-intro"><span className="launch-kicker">PROJECT SETUP</span><h2 id="launch-title">From domain to first send.</h2><p>Set up transactional email for sign-in links, receipts, and everything your app sends next.</p></div>
      <ol className="launch-steps">
        {steps.map(({ icon: Icon, title, text, to, action }, i) => <li key={to} className={!waiting && stage === i ? "current" : ""}>
          <span className="launch-icon">{!waiting && i < stage ? <Check /> : <Icon />}</span>
          <div><span className="launch-step">STEP {String(i + 1).padStart(2, "0")}{!waiting && i < stage && " · READY"}</span><h3>{title}</h3><p>{text}</p>{!waiting && stage === i && (
            i === 0 && !canManage && !senders.length ? <p className="launch-help">Ask a project owner or admin to connect a domain.</p> : <Link className="btn launch-cta sm" to={to}>{action}<ArrowRight /></Link>
          )}</div>
        </li>)}
      </ol>
      {waiting && <p className="launch-help" role="status">{domains.error || keys.error ? "Setup progress is unavailable. Open Domains or API keys to continue." : "Checking project setup…"}</p>}
    </section>
  );
}

function lastDays(count: number): string[] {
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) out.push(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

function shortDate(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}
