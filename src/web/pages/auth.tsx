import { useState, type FormEvent } from "react";
import { api, type AuthState } from "../api";
import { errorMessage, Field, Notice } from "../ui";

function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth">
      <aside className="auth-side">
        <div className="row" style={{ gap: 10, color: "#fff", fontFamily: "var(--font-display)", fontWeight: 650, fontSize: 17 }}>
          <img src="/cfmailos-icon.png" alt="" width={26} height={26} style={{ borderRadius: 7 }} />CFMailOS
        </div>
        <div>
          <div className="auth-route" aria-hidden>
            <div><span className="stamp">Sent</span>POST /emails</div>
            <div><span className="stamp">Deliv&shy;ered</span>cf.email.sending.message.delivered</div>
            <div><span className="stamp">Rec&shy;eived</span>email.received</div>
          </div>
          <h1>Your own email API, running on your Cloudflare account.</h1>
          <p>Send, receive and track email for every project from one Worker. Works with the Resend SDK.</p>
        </div>
        <p className="small">Self-hosted · Apache-2.0</p>
      </aside>
      <main className="auth-main">
        <div className="auth-card">{children}</div>
      </main>
    </div>
  );
}

export function AuthScreen({ state }: { state: AuthState }) {
  const [mode, setMode] = useState<"login" | "recovery">("login");
  if (state.setupRequired) return <AuthLayout><SetupForm state={state} /></AuthLayout>;
  return <AuthLayout>{mode === "login" ? <LoginForm state={state} onRecovery={() => setMode("recovery")} /> : <RecoveryForm onBack={() => setMode("login")} />}</AuthLayout>;
}

function SetupForm({ state }: { state: AuthState }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api("/auth/setup", { body: { email: form.get("email"), name: form.get("name"), projectName: form.get("projectName"), setupToken: form.get("setupToken") } });
      window.location.href = "/domains";
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit}>
      <h2>Set up CFMailOS</h2>
      <p>Create the owner account. You'll use this email to sign in.</p>
      {!state.setupTokenConfigured && <Notice tone="warn">Set the <code>SETUP_TOKEN</code> secret (24+ characters) on the Worker first, then reload this page.</Notice>}
      <Field label="Your email"><input className="input" name="email" type="email" autoComplete="email" required /></Field>
      <Field label="Your name"><input className="input" name="name" autoComplete="name" /></Field>
      <Field label="First project" hint="One project per app or product. You can add more later."><input className="input" name="projectName" placeholder="My SaaS" required /></Field>
      <Field label="Setup token" hint="The SETUP_TOKEN secret you configured on the Worker."><input className="input mono" name="setupToken" type="password" autoComplete="off" required /></Field>
      {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
      <div className="form-actions"><button className="btn primary" disabled={busy}>{busy ? "Creating…" : "Create owner account"}</button></div>
    </form>
  );
}

function LoginForm({ state, onRecovery }: { state: AuthState; onRecovery: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [devLink, setDevLink] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get("email"));
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ devLink?: string }>("/auth/login", { body: { email } });
      setSentTo(email);
      setDevLink(result.devLink ?? null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }
  if (sentTo) {
    return (
      <div>
        <h2>Check your inbox</h2>
        <p>If {sentTo} has an account, a sign-in link is on its way. It works once and expires in 15 minutes.</p>
        {devLink && <Notice tone="ok">Local development: <a href={devLink}>open the sign-in link</a>.</Notice>}
        <div className="auth-alt"><button type="button" className="linkish" onClick={() => setSentTo(null)}>Use a different email</button></div>
      </div>
    );
  }
  return (
    <form onSubmit={submit}>
      <h2>Sign in</h2>
      <p>We'll email you a link to sign in. No password needed.</p>
      {!state.emailSignIn && !state.devMode && <Notice tone="warn">Email sign-in isn't configured yet. An admin can sign in with the setup token and choose a sender in Settings.</Notice>}
      <Field label="Email"><input className="input" name="email" type="email" autoComplete="email" required autoFocus /></Field>
      {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
      <div className="form-actions"><button className="btn primary" disabled={busy}>{busy ? "Sending…" : "Email me a sign-in link"}</button></div>
      {state.setupTokenConfigured && <div className="auth-alt"><button type="button" className="linkish" onClick={onRecovery}>Admin? Sign in with the setup token</button></div>}
    </form>
  );
}

function RecoveryForm({ onBack }: { onBack: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api("/auth/recovery", { body: { email: form.get("email"), setupToken: form.get("setupToken") } });
      window.location.href = "/";
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit}>
      <h2>Admin sign-in</h2>
      <p>For instance admins when email sign-in isn't available. Remove the SETUP_TOKEN secret to turn this off.</p>
      <Field label="Admin email"><input className="input" name="email" type="email" autoComplete="email" required /></Field>
      <Field label="Setup token"><input className="input mono" name="setupToken" type="password" autoComplete="off" required /></Field>
      {error && <div style={{ marginTop: 16 }}><Notice tone="bad">{error}</Notice></div>}
      <div className="form-actions"><button className="btn primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button></div>
      <div className="auth-alt"><button type="button" className="linkish" onClick={onBack}>Back to email sign-in</button></div>
    </form>
  );
}

/** Landing page for magic links. The token sits in the URL fragment so it never reaches server logs. */
export function VerifyLink() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(token ? null : "This link is missing its token. Request a new sign-in link.");
  async function continueSignIn() {
    setBusy(true);
    setError(null);
    try {
      await api("/auth/verify", { body: { token } });
      window.location.replace("/");
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
    }
  }
  return (
    <AuthLayout>
      <h2>Sign in to CFMailOS</h2>
      <p>Continue to finish signing in on this device.</p>
      {error && <div style={{ marginBottom: 16 }}><Notice tone="bad">{error}</Notice></div>}
      {token && <button type="button" className="btn primary" disabled={busy} onClick={continueSignIn}>{busy ? "Signing in…" : "Continue"}</button>}
      <div className="auth-alt"><a href="/" className="linkish">Back to sign-in</a></div>
    </AuthLayout>
  );
}
