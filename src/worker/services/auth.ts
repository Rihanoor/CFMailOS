import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { instanceSettings, loginTokens, projectMembers, projects, sessions, users } from "../db/schema";
import { isEmail, parseAddress } from "../lib/address";
import { newId, randomToken, sha256Hex, timingSafeEqual } from "../lib/crypto";
import { AppError, badRequest } from "../lib/errors";

export type UserRow = typeof users.$inferSelect;

export const SESSION_COOKIE = "cfm_session";
const SESSION_DAYS = 30;
const LOGIN_TOKEN_MINUTES = 15;
const INVITE_TOKEN_DAYS = 7;
const MAX_LINKS_PER_15_MIN = 5;

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export async function createSession(db: Db, userId: string, request: Request): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  await db.insert(sessions).values({
    id: newId("ses"), userId, tokenHash: await sha256Hex(token), expiresAt,
    userAgent: request.headers.get("user-agent")?.slice(0, 300) ?? null, ip: request.headers.get("cf-connecting-ip"),
  });
  await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId));
  return { token, expiresAt };
}

export async function userFromSession(db: Db, token: string | undefined): Promise<UserRow | null> {
  if (!token) return null;
  const session = await db.query.sessions.findFirst({ where: and(eq(sessions.tokenHash, await sha256Hex(token)), gt(sessions.expiresAt, new Date())) });
  if (!session) return null;
  const user = await db.query.users.findFirst({ where: eq(users.id, session.userId) });
  if (!user) return null;
  if (!session.lastSeenAt || Date.now() - session.lastSeenAt.getTime() > 5 * 60_000) {
    await db.update(sessions).set({ lastSeenAt: new Date() }).where(eq(sessions.id, session.id));
  }
  return user;
}

export async function destroySession(db: Db, token: string | undefined): Promise<void> {
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, await sha256Hex(token)));
}

export function sessionCookie(request: Request, token: string, expiresAt: Date): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Expires=${expiresAt.toUTCString()}${secure}`;
}

export function clearSessionCookie(request: Request): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// First-run setup and emergency sign-in
// ---------------------------------------------------------------------------

export async function userCount(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(users);
  return Number(row?.count ?? 0);
}

function checkSetupToken(env: Env, token: string): void {
  const expected = env.SETUP_TOKEN ?? "";
  if (expected.length < 24) throw new AppError(403, "setup_disabled", "Set a SETUP_TOKEN secret of at least 24 characters to use this.");
  if (!timingSafeEqual(expected, token)) throw new AppError(403, "invalid_setup_token", "The setup token is incorrect.");
}

/** Creates the first instance admin and their first project. Only works while no users exist. */
export async function setupInstance(env: Env, db: Db, input: { email: string; name?: string; projectName?: string; setupToken: string }): Promise<UserRow> {
  checkSetupToken(env, input.setupToken);
  if ((await userCount(db)) > 0) throw new AppError(409, "already_set_up", "This instance is already set up. Sign in instead.");
  const email = input.email.trim().toLowerCase();
  if (!isEmail(email)) throw badRequest("Enter a valid email address.");
  const user: typeof users.$inferInsert = { id: newId("usr"), email, name: input.name?.trim() || null, isAdmin: true };
  const projectId = newId("prj");
  await db.batch([
    db.insert(users).values(user),
    db.insert(projects).values({ id: projectId, name: input.projectName?.trim() || "My project" }),
    db.insert(projectMembers).values({ projectId, userId: user.id!, role: "owner" }),
  ]);
  return (await db.query.users.findFirst({ where: eq(users.id, user.id!) }))!;
}

/** Signs in an instance admin with the setup token (for recovery when email is not working). */
export async function recoverySignIn(env: Env, db: Db, email: string, setupToken: string): Promise<UserRow> {
  checkSetupToken(env, setupToken);
  const user = await db.query.users.findFirst({ where: eq(users.email, email.trim().toLowerCase()) });
  if (!user?.isAdmin) throw new AppError(403, "invalid_setup_token", "Recovery sign-in is only available to instance admins.");
  return user;
}

// ---------------------------------------------------------------------------
// Magic links
// ---------------------------------------------------------------------------

export async function issueLoginToken(db: Db, email: string, purpose: "login" | "invite"): Promise<string> {
  const token = randomToken(32);
  const lifetime = purpose === "invite" ? INVITE_TOKEN_DAYS * 86_400_000 : LOGIN_TOKEN_MINUTES * 60_000;
  await db.insert(loginTokens).values({ id: newId("lt"), email, tokenHash: await sha256Hex(token), purpose, expiresAt: new Date(Date.now() + lifetime) });
  return token;
}

export function loginLink(env: Env, token: string, request?: Request): string {
  // In local development the dev server may not be on APP_URL's port; link back to where the request came from.
  const base = request && isLocalDev(env, request) ? new URL(request.url).origin : env.APP_URL.replace(/\/$/, "");
  return `${base}/auth/verify#token=${encodeURIComponent(token)}`;
}

export interface LoginRequestResult {
  /** Present only in local development, so the link can be clicked without email. */
  devLink?: string;
}

/**
 * Emails a sign-in link if the address belongs to a user. The response never
 * reveals whether the address exists.
 */
export async function requestLoginLink(env: Env, db: Db, request: Request, rawEmail: string): Promise<LoginRequestResult> {
  const email = rawEmail.trim().toLowerCase();
  if (!isEmail(email)) throw badRequest("Enter a valid email address.");
  const user = await db.query.users.findFirst({ where: eq(users.email, email) });
  if (!user) return {};
  const [recent] = await db.select({ count: sql<number>`count(*)` }).from(loginTokens).where(and(eq(loginTokens.email, email), gt(loginTokens.createdAt, new Date(Date.now() - 15 * 60_000))));
  if (Number(recent?.count ?? 0) >= MAX_LINKS_PER_15_MIN) throw new AppError(429, "rate_limit_exceeded", "Too many sign-in links requested. Try again in a few minutes.");
  const token = await issueLoginToken(db, email, "login");
  const link = loginLink(env, token, request);
  if (isLocalDev(env, request)) return { devLink: link };
  await sendSystemEmail(env, db, email, "Your CFMailOS sign-in link", signInHtml(link, "Sign in to CFMailOS", "Click the button below to sign in. The link expires in 15 minutes and can be used once."), `Sign in to CFMailOS: ${link}\n\nThe link expires in 15 minutes.`);
  return {};
}

export async function consumeLoginToken(db: Db, token: string): Promise<UserRow> {
  const row = await db.query.loginTokens.findFirst({ where: and(eq(loginTokens.tokenHash, await sha256Hex(token)), isNull(loginTokens.usedAt), gt(loginTokens.expiresAt, new Date())) });
  if (!row) throw new AppError(400, "invalid_link", "This sign-in link is invalid or has expired. Request a new one.");
  const [claimed] = await db.update(loginTokens).set({ usedAt: new Date() }).where(and(eq(loginTokens.id, row.id), isNull(loginTokens.usedAt))).returning({ id: loginTokens.id });
  if (!claimed) throw new AppError(400, "invalid_link", "This sign-in link has already been used.");
  const user = await db.query.users.findFirst({ where: eq(users.email, row.email) });
  if (!user) throw new AppError(400, "invalid_link", "This account no longer exists.");
  return user;
}

export function isLocalDev(env: Env, request: Request): boolean {
  const host = new URL(request.url).hostname;
  return env.DEV_MODE === "true" && (host === "localhost" || host === "127.0.0.1");
}

// ---------------------------------------------------------------------------
// System email (sign-in links and invitations)
// ---------------------------------------------------------------------------

export async function getSetting(db: Db, key: string): Promise<string | null> {
  const row = await db.query.instanceSettings.findFirst({ where: eq(instanceSettings.key, key) });
  return row?.value ?? null;
}

export async function setSetting(db: Db, key: string, value: string | null): Promise<void> {
  if (value === null) {
    await db.delete(instanceSettings).where(eq(instanceSettings.key, key));
    return;
  }
  await db.insert(instanceSettings).values({ key, value, updatedAt: new Date() }).onConflictDoUpdate({ target: instanceSettings.key, set: { value, updatedAt: new Date() } });
}

export async function sendSystemEmail(env: Env, db: Db, to: string, subject: string, html: string, text: string): Promise<void> {
  const sender = await getSetting(db, "system_sender");
  const from = sender ? parseAddress(sender) : null;
  if (!from) throw new AppError(424, "system_sender_missing", "Email sign-in is not configured yet. An admin needs to choose a sender in Settings. Admins can sign in with the setup token meanwhile.");
  await env.EMAIL.send({ from: from.name ? { email: from.email, name: from.name } : from.email, to, subject, html, text });
}

export function signInHtml(link: string, heading: string, body: string): string {
  const escape = (value: string) => value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!doctype html><html><body style="margin:0;padding:32px 16px;background:#f5f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#15191e">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" style="max-width:440px;background:#ffffff;border:1px solid #e3e6ea;border-radius:12px" cellpadding="0" cellspacing="0"><tr><td style="padding:32px">
<p style="margin:0 0 20px;font-size:13px;font-weight:600;letter-spacing:.02em;color:#d8502a">CFMailOS</p>
<h1 style="margin:0 0 12px;font-size:20px;line-height:1.3">${escape(heading)}</h1>
<p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:#4d5661">${escape(body)}</p>
<a href="${escape(link)}" style="display:inline-block;background:#15191e;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 18px;border-radius:8px">Continue</a>
<p style="margin:24px 0 0;font-size:12px;line-height:1.6;color:#8a929c">If you didn't request this, you can ignore this email.</p>
</td></tr></table></td></tr></table></body></html>`;
}
