import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, BookOpen, ChevronDown, Globe, Inbox, KeyRound, LayoutGrid, LogOut, Menu, Moon, Send, Settings, ShieldOff, Sun, Users, Webhook } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import { api, ApiError, getProjectId, setProjectId, type AuthState, type Me, type Role } from "./api";
import { AuthScreen, VerifyLink } from "./pages/auth";
import { DocsPage } from "./pages/docs";
import { DomainDetailPage, DomainsPage } from "./pages/domains";
import { EmailDetailPage, EmailsPage } from "./pages/emails";
import { ApiKeysPage } from "./pages/keys";
import { LogsPage } from "./pages/logs";
import { OverviewPage } from "./pages/overview";
import { ReceivedDetailPage, ReceivedPage } from "./pages/received";
import { SettingsPage } from "./pages/settings";
import { SuppressionsPage } from "./pages/suppressions";
import { TeamPage } from "./pages/team";
import { WebhooksPage } from "./pages/webhooks";
import { Loading } from "./ui";

interface Session {
  me: Me;
  project: Me["projects"][number] | null;
  role: Role | null;
  switchProject: (id: string) => void;
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside of the app shell");
  return session;
}

export function useCan(...roles: Role[]): boolean {
  const { role } = useSession();
  return Boolean(role && roles.includes(role));
}

export function App() {
  const location = useLocation();
  if (location.pathname === "/auth/verify") return <VerifyLink />;
  return <Gate />;
}

function Gate() {
  const me = useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/me"), retry: false });
  const authState = useQuery({ queryKey: ["auth-state"], queryFn: () => api<AuthState>("/auth/state"), enabled: me.error instanceof ApiError && me.error.status === 401 });
  if (me.isPending) return <Loading />;
  if (me.error) {
    if (!(me.error instanceof ApiError) || me.error.status !== 401) return <Loading label={`Could not reach CFMailOS: ${me.error.message}`} />;
    if (!authState.data) return <Loading />;
    return <AuthScreen state={authState.data} />;
  }
  return <Shell me={me.data} />;
}

function Shell({ me }: { me: Me }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [projectId, setProject] = useState<string | null>(() => {
    const stored = getProjectId();
    return me.projects.some((p) => p.id === stored) ? stored : me.projects[0]?.id ?? null;
  });
  useEffect(() => setProjectId(projectId), [projectId]);
  const project = me.projects.find((p) => p.id === projectId) ?? null;
  const session: Session = {
    me,
    project,
    role: project?.role ?? null,
    switchProject: (id) => {
      setProjectId(id);
      setProject(id);
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] === "p" });
      navigate("/");
    },
  };
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setMenuOpen(false), [location.pathname]);

  return (
    <SessionContext.Provider value={session}>
      <div className="shell">
        <Rail open={menuOpen} />
        <div>
          <div className="mobile-bar">
            <button type="button" className="btn icon" aria-label="Open menu" onClick={() => setMenuOpen(true)}><Menu /></button>
            <strong>CFMailOS</strong>
          </div>
          <main className="main" onClick={() => menuOpen && setMenuOpen(false)}>
            {project ? <ProjectRoutes key={project.id} /> : <NoProject />}
          </main>
        </div>
      </div>
    </SessionContext.Provider>
  );
}

function ProjectRoutes() {
  return (
    <Routes>
      <Route path="/" element={<OverviewPage />} />
      <Route path="/emails" element={<EmailsPage />} />
      <Route path="/emails/:id" element={<EmailDetailPage />} />
      <Route path="/received" element={<ReceivedPage />} />
      <Route path="/received/:id" element={<ReceivedDetailPage />} />
      <Route path="/domains" element={<DomainsPage />} />
      <Route path="/domains/:id" element={<DomainDetailPage />} />
      <Route path="/api-keys" element={<ApiKeysPage />} />
      <Route path="/webhooks" element={<WebhooksPage />} />
      <Route path="/logs" element={<LogsPage />} />
      <Route path="/suppressions" element={<SuppressionsPage />} />
      <Route path="/team" element={<TeamPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/docs" element={<DocsPage />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function NoProject() {
  const { me } = useSession();
  return (
    <div className="page">
      <div className="panel"><div className="empty">
        <strong>You're not in any project yet</strong>
        <p>{me.user.isAdmin ? "Create a project from Settings to get started." : "Ask a project owner to invite you."}</p>
      </div></div>
      {me.user.isAdmin && <div style={{ marginTop: 20 }}><SettingsPage /></div>}
    </div>
  );
}

const NAV: ({ section: string } | { to: string; label: string; icon: typeof Send; end?: boolean })[] = [
  { to: "/", label: "Overview", icon: LayoutGrid, end: true },
  { section: "Sending" },
  { to: "/emails", label: "Emails", icon: Send },
  { to: "/domains", label: "Domains", icon: Globe },
  { section: "Receiving" },
  { to: "/received", label: "Received", icon: Inbox },
  { section: "Developers" },
  { to: "/api-keys", label: "API keys", icon: KeyRound },
  { to: "/webhooks", label: "Webhooks", icon: Webhook },
  { to: "/logs", label: "Logs", icon: Activity },
  { to: "/suppressions", label: "Suppressions", icon: ShieldOff },
  { to: "/docs", label: "Quickstart", icon: BookOpen },
  { section: "Project" },
  { to: "/team", label: "Team", icon: Users },
  { to: "/settings", label: "Settings", icon: Settings },
];

function Rail({ open }: { open: boolean }) {
  const { me, project, switchProject } = useSession();
  const queryClient = useQueryClient();
  return (
    <aside className={`rail ${open ? "open" : ""}`}>
      <NavLink to="/" className="rail-brand"><img src="/cfmailos-icon.png" alt="" />CFMailOS</NavLink>
      {me.projects.length > 0 && (
        <div className="project-switch">
          <select aria-label="Project" value={project?.id ?? ""} onChange={(event) => switchProject(event.target.value)}>
            {me.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <ChevronDown aria-hidden />
        </div>
      )}
      <nav aria-label="Main">
        {NAV.map((item) => "section" in item
          ? <div key={item.section} className="rail-section">{item.section}</div>
          : <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `rail-link ${isActive ? "active" : ""}`}><item.icon aria-hidden />{item.label}</NavLink>)}
      </nav>
      <div className="rail-foot">
        <div className="rail-user"><span title={me.user.email}>{me.user.name ? `${me.user.name} · ` : ""}{me.user.email}</span></div>
        <div className="rail-actions">
          <ThemeToggle />
          <button type="button" className="rail-icon" aria-label="Sign out" title="Sign out" onClick={async () => {
            await api("/auth/logout", { method: "POST", body: {} });
            queryClient.clear();
            window.location.href = "/";
          }}><LogOut /></button>
        </div>
      </div>
    </aside>
  );
}

function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches));
  return (
    <button type="button" className="rail-icon" aria-label={dark ? "Use light theme" : "Use dark theme"} title={dark ? "Light theme" : "Dark theme"} onClick={() => {
      const next = dark ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      localStorage.setItem("cfmailos:theme", next);
      setDark(!dark);
    }}>{dark ? <Sun /> : <Moon />}</button>
  );
}

/** Query key helper: project-scoped data is namespaced so switching projects clears it. */
export function pk(...parts: unknown[]): unknown[] {
  return ["p", getProjectId(), ...parts];
}

export function Gated({ roles, children }: { roles: Role[]; children: ReactNode }) {
  return useCan(...roles) ? <>{children}</> : null;
}
