import { and, desc, eq, gte, inArray, like, lt, or, sql, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { can, ROLES, WEBHOOK_EVENTS, type DomainRecord, type Permission, type Role } from "../../shared/types";
import { cloudflareFromEnv } from "../cloudflare/api";
import * as cf from "../cloudflare/resources";
import { getDb, type Db } from "../db/client";
import { paginate } from "../db/paginate";
import { apiKeys, apiLogs, domains, emailEvents, emails, forwardingRules, projectMembers, projects, receivedEmails, sessions, suppressions, users, webhookDeliveries, webhooks } from "../db/schema";
import { isEmail, localPartOf, parseAddress } from "../lib/address";
import { newId } from "../lib/crypto";
import { AppError, badRequest, forbidden, notFound, toAppError } from "../lib/errors";
import { parsePageQuery } from "../lib/pagination";
import { createApiKey } from "../services/api-keys";
import * as auth from "../services/auth";
import { addDomain, getProjectDomain, messageOf, parseJson, removeDomain, syncDomain, updateDomain, type DomainRow } from "../services/domains";
import { parseSendEmail } from "../services/email-input";
import { messageKey, queueEmails } from "../services/emails";
import { contentDisposition } from "../services/files";
import { receivedKey, type StoredAttachment } from "../services/inbound";
import { decryptSecret, encryptSecret, generateSigningSecret, retryDelivery, sendTestEvent, validateWebhookEndpoint } from "../services/webhooks";
import { addSuppression } from "./resend";

/**
 * Private API used by the dashboard. Authenticated with a session cookie; every
 * state-changing request must carry the `x-cfmailos: 1` header (CSRF defence:
 * browsers cannot add custom headers cross-site without a CORS preflight, and
 * this API never answers preflights). Project-scoped routes take the project
 * from the `x-project-id` header (or `?project=` for iframe/download URLs).
 */

type Vars = { db: Db; user: auth.UserRow; projectId: string; role: Role };
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;

export const appApi = new Hono<{ Bindings: Env; Variables: Vars }>().basePath("/app-api");

appApi.onError((error, c) => {
  const e = toAppError(error);
  return c.json({ error: { name: e.name, message: e.message, ...(e.details ? { details: e.details } : {}) } }, e.status as 400);
});
appApi.notFound((c) => c.json({ error: { name: "not_found", message: "Not found" } }, 404));

appApi.use("*", async (c, next) => {
  c.set("db", getDb(c.env));
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    if (c.req.header("x-cfmailos") !== "1") throw forbidden("Missing request header.");
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(c.req.url).origin) throw forbidden("Cross-origin request blocked.");
  }
  await next();
  c.header("cache-control", "no-store");
});

// ---------------------------------------------------------------------------
// Authentication (public)
// ---------------------------------------------------------------------------

appApi.get("/auth/state", async (c) => {
  const db = c.get("db");
  return c.json({
    setupRequired: (await auth.userCount(db)) === 0,
    emailSignIn: Boolean(await auth.getSetting(db, "system_sender")),
    devMode: auth.isLocalDev(c.env, c.req.raw),
    setupTokenConfigured: (c.env.SETUP_TOKEN ?? "").length >= 24,
  });
});

appApi.post("/auth/setup", async (c) => {
  const body = z.object({ email: z.string(), name: z.string().optional(), projectName: z.string().optional(), setupToken: z.string() }).parse(await c.req.json());
  const user = await auth.setupInstance(c.env, c.get("db"), body);
  return startSession(c, user);
});

appApi.post("/auth/login", async (c) => {
  const body = z.object({ email: z.string() }).parse(await c.req.json());
  const result = await auth.requestLoginLink(c.env, c.get("db"), c.req.raw, body.email);
  return c.json({ ok: true, ...result });
});

appApi.post("/auth/verify", async (c) => {
  const body = z.object({ token: z.string().min(10) }).parse(await c.req.json());
  const user = await auth.consumeLoginToken(c.get("db"), body.token);
  return startSession(c, user);
});

appApi.post("/auth/recovery", async (c) => {
  const body = z.object({ email: z.string(), setupToken: z.string() }).parse(await c.req.json());
  const user = await auth.recoverySignIn(c.env, c.get("db"), body.email, body.setupToken);
  return startSession(c, user);
});

appApi.post("/auth/logout", async (c) => {
  await auth.destroySession(c.get("db"), auth.readCookie(c.req.raw, auth.SESSION_COOKIE));
  c.header("set-cookie", auth.clearSessionCookie(c.req.raw));
  return c.json({ ok: true });
});

async function startSession(c: Ctx, user: auth.UserRow): Promise<Response> {
  const session = await auth.createSession(c.get("db"), user.id, c.req.raw);
  c.header("set-cookie", auth.sessionCookie(c.req.raw, session.token, session.expiresAt));
  return c.json({ ok: true });
}

// ---------------------------------------------------------------------------
// Everything below requires a session
// ---------------------------------------------------------------------------

appApi.use("*", async (c, next) => {
  if (c.req.path.startsWith("/app-api/auth/")) return next();
  const user = await auth.userFromSession(c.get("db"), auth.readCookie(c.req.raw, auth.SESSION_COOKIE));
  if (!user) throw new AppError(401, "unauthorized", "Please sign in.");
  c.set("user", user);
  const projectId = c.req.header("x-project-id") ?? c.req.query("project");
  if (projectId) {
    const role = await roleIn(c.get("db"), user, projectId);
    if (!role) throw notFound("Project not found");
    c.set("projectId", projectId);
    c.set("role", role);
  }
  return next();
});

async function roleIn(db: Db, user: auth.UserRow, projectId: string): Promise<Role | null> {
  const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
  if (!project) return null;
  if (user.isAdmin) return "owner";
  const member = await db.query.projectMembers.findFirst({ where: and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, user.id)) });
  return member?.role ?? null;
}

function project(c: Ctx, permission: Permission = "read"): string {
  const projectId = c.get("projectId");
  if (!projectId) throw badRequest("Select a project first.");
  if (!can(c.get("role"), permission)) throw forbidden();
  return projectId;
}

function requireAdmin(c: Ctx): void {
  if (!c.get("user").isAdmin) throw forbidden("Only instance admins can do this.");
}

appApi.get("/me", async (c) => {
  const db = c.get("db");
  const user = c.get("user");
  const rows = user.isAdmin
    ? (await db.select().from(projects).orderBy(projects.createdAt)).map((p) => ({ id: p.id, name: p.name, retentionDays: p.retentionDays, role: "owner" as Role }))
    : (await db.select({ id: projects.id, name: projects.name, retentionDays: projects.retentionDays, role: projectMembers.role }).from(projectMembers).innerJoin(projects, eq(projects.id, projectMembers.projectId)).where(eq(projectMembers.userId, user.id)).orderBy(projects.createdAt));
  return c.json({ user: { id: user.id, email: user.email, name: user.name, isAdmin: user.isAdmin }, projects: rows, apiUrl: c.env.API_URL });
});

appApi.patch("/me", async (c) => {
  const body = z.object({ name: z.string().max(80) }).parse(await c.req.json());
  await c.get("db").update(users).set({ name: body.name.trim() || null }).where(eq(users.id, c.get("user").id));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

appApi.post("/projects", async (c) => {
  requireAdmin(c);
  const body = z.object({ name: z.string().trim().min(1).max(60) }).parse(await c.req.json());
  const id = newId("prj");
  await c.get("db").batch([
    c.get("db").insert(projects).values({ id, name: body.name }),
    c.get("db").insert(projectMembers).values({ projectId: id, userId: c.get("user").id, role: "owner" }),
  ]);
  return c.json({ id });
});

appApi.patch("/project", async (c) => {
  const projectId = project(c, "manageProject");
  const body = z.object({ name: z.string().trim().min(1).max(60).optional(), retentionDays: z.number().int().min(1).max(365).optional() }).parse(await c.req.json());
  await c.get("db").update(projects).set(body).where(eq(projects.id, projectId));
  return c.json({ ok: true });
});

appApi.delete("/project", async (c) => {
  const projectId = project(c, "manageProject");
  const db = c.get("db");
  const domainCount = await db.select({ id: domains.id }).from(domains).where(eq(domains.projectId, projectId)).limit(1);
  if (domainCount.length) throw badRequest("Remove this project's domains first, so their Cloudflare configuration is cleaned up.");
  await db.delete(projects).where(eq(projects.id, projectId));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Team
// ---------------------------------------------------------------------------

appApi.get("/members", async (c) => {
  const projectId = project(c);
  const rows = await c.get("db").select({ userId: users.id, email: users.email, name: users.name, role: projectMembers.role, lastLoginAt: users.lastLoginAt, createdAt: projectMembers.createdAt })
    .from(projectMembers).innerJoin(users, eq(users.id, projectMembers.userId)).where(eq(projectMembers.projectId, projectId)).orderBy(projectMembers.createdAt);
  return c.json({ data: rows });
});

appApi.post("/members", async (c) => {
  const projectId = project(c, "manageMembers");
  const db = c.get("db");
  const body = z.object({ email: z.string(), role: z.enum(ROLES) }).parse(await c.req.json());
  const email = body.email.trim().toLowerCase();
  if (!isEmail(email)) throw badRequest("Enter a valid email address.");
  if (body.role === "owner" && c.get("role") !== "owner") throw forbidden("Only owners can add owners.");
  let user = await db.query.users.findFirst({ where: eq(users.email, email) });
  if (!user) {
    const id = newId("usr");
    await db.insert(users).values({ id, email });
    user = (await db.query.users.findFirst({ where: eq(users.id, id) }))!;
  }
  const existing = await db.query.projectMembers.findFirst({ where: and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, user.id)) });
  if (existing) throw badRequest(`${email} is already a member of this project.`);
  await db.insert(projectMembers).values({ projectId, userId: user.id, role: body.role });

  const projectRow = (await db.query.projects.findFirst({ where: eq(projects.id, projectId) }))!;
  const token = await auth.issueLoginToken(db, email, "invite");
  const link = auth.loginLink(c.env, token, c.req.raw);
  let emailed = false;
  if (!auth.isLocalDev(c.env, c.req.raw)) {
    try {
      const inviter = c.get("user").name ?? c.get("user").email;
      await auth.sendSystemEmail(c.env, db, email, `You've been invited to ${projectRow.name} on CFMailOS`,
        auth.signInHtml(link, `Join ${projectRow.name}`, `${inviter} invited you to the ${projectRow.name} project on CFMailOS. The link works for 7 days.`),
        `${inviter} invited you to ${projectRow.name} on CFMailOS: ${link}`);
      emailed = true;
    } catch {
      emailed = false;
    }
  }
  return c.json({ ok: true, emailed, ...(emailed ? {} : { inviteLink: link }) });
});

appApi.patch("/members/:userId", async (c) => {
  const projectId = project(c, "manageMembers");
  const body = z.object({ role: z.enum(ROLES) }).parse(await c.req.json());
  const db = c.get("db");
  const target = await db.query.projectMembers.findFirst({ where: and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, c.req.param("userId"))) });
  if (!target) throw notFound("Member not found");
  if ((target.role === "owner" || body.role === "owner") && c.get("role") !== "owner") throw forbidden("Only owners can change owner roles.");
  if (target.role === "owner" && body.role !== "owner") await assertAnotherOwner(db, projectId, target.userId);
  await db.update(projectMembers).set({ role: body.role }).where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, target.userId)));
  return c.json({ ok: true });
});

appApi.delete("/members/:userId", async (c) => {
  const projectId = project(c, "manageMembers");
  const db = c.get("db");
  const target = await db.query.projectMembers.findFirst({ where: and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, c.req.param("userId"))) });
  if (!target) throw notFound("Member not found");
  if (target.role === "owner" && c.get("role") !== "owner") throw forbidden("Only owners can remove owners.");
  if (target.role === "owner") await assertAnotherOwner(db, projectId, target.userId);
  await db.delete(projectMembers).where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, target.userId)));
  // A user with no projects left (and not an admin) is removed entirely, including sessions.
  const remaining = await db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.userId, target.userId)).limit(1);
  const user = await db.query.users.findFirst({ where: eq(users.id, target.userId) });
  if (!remaining.length && user && !user.isAdmin) await db.delete(users).where(eq(users.id, target.userId));
  return c.json({ ok: true });
});

async function assertAnotherOwner(db: Db, projectId: string, excludingUserId: string): Promise<void> {
  const owners = await db.select({ userId: projectMembers.userId }).from(projectMembers).where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.role, "owner")));
  if (!owners.some((o) => o.userId !== excludingUserId)) throw badRequest("A project needs at least one owner.");
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

appApi.get("/overview", async (c) => {
  const projectId = project(c);
  const db = c.get("db");
  const since = new Date(Date.now() - 14 * 86_400_000);
  const [byStatus, daily, domainRows, received, recent] = await Promise.all([
    db.select({ status: emails.lastEvent, count: sql<number>`count(*)` }).from(emails).where(and(eq(emails.projectId, projectId), gte(emails.createdAt, since))).groupBy(emails.lastEvent),
    db.select({ day: sql<string>`strftime('%Y-%m-%d', ${emails.createdAt} / 1000, 'unixepoch')`, count: sql<number>`count(*)` }).from(emails).where(and(eq(emails.projectId, projectId), gte(emails.createdAt, since))).groupBy(sql`1`),
    db.select({ id: domains.id, name: domains.name, status: domains.status }).from(domains).where(eq(domains.projectId, projectId)),
    db.select({ count: sql<number>`count(*)` }).from(receivedEmails).where(and(eq(receivedEmails.projectId, projectId), gte(receivedEmails.createdAt, since))),
    db.select().from(emails).where(eq(emails.projectId, projectId)).orderBy(desc(emails.createdAt)).limit(6),
  ]);
  return c.json({
    statuses: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.count)])),
    daily: daily.map((r) => ({ day: r.day, count: Number(r.count) })),
    domains: domainRows,
    receivedCount: Number(received[0]?.count ?? 0),
    recent: recent.map(emailSummary),
  });
});

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

function domainView(row: DomainRow) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    zoneName: row.zoneName,
    zoneStatus: row.zoneStatus,
    nameservers: parseJson<string[]>(row.nameservers, []),
    isApex: row.name === row.zoneName,
    sending: { enabled: row.sendingEnabled, status: row.sendingStatus, origin: row.sendingOrigin },
    events: { status: row.eventsStatus },
    receiving: { enabled: row.receivingEnabled, status: row.receivingStatus, addresses: parseJson<string[]>(row.receivingAddresses, []) },
    openTracking: row.openTracking,
    clickTracking: row.clickTracking,
    records: parseJson<DomainRecord[]>(row.records, []),
    lastError: row.lastError,
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

appApi.get("/domains", async (c) => {
  const projectId = project(c);
  const rows = await c.get("db").select().from(domains).where(eq(domains.projectId, projectId)).orderBy(desc(domains.createdAt));
  return c.json({ data: rows.map(domainView) });
});

appApi.get("/domains/:id", async (c) => {
  const domain = await getProjectDomain(c.get("db"), project(c), c.req.param("id"));
  return c.json(domainView(domain));
});

const domainInput = z.object({
  name: z.string(),
  sending: z.boolean().optional(),
  receiving: z.boolean().optional(),
  receivingAddresses: z.array(z.string()).optional(),
  openTracking: z.boolean().optional(),
  clickTracking: z.boolean().optional(),
  createZone: z.string().optional(),
  confirm: z.boolean().optional(),
});

appApi.post("/domains", async (c) => {
  const projectId = project(c, "manageDomains");
  const body = domainInput.parse(await c.req.json());
  const domain = await addDomain(c.env, c.get("db"), projectId, body);
  return c.json(domainView(domain));
});

appApi.post("/domains/:id/verify", async (c) => {
  const projectId = project(c, "manageDomains");
  const body = z.object({ confirm: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
  const domain = await getProjectDomain(c.get("db"), projectId, c.req.param("id"));
  return c.json(domainView(await syncDomain(c.env, c.get("db"), domain.id, { repair: true, confirm: body.confirm })));
});

appApi.patch("/domains/:id", async (c) => {
  const projectId = project(c, "manageDomains");
  const body = domainInput.omit({ name: true, createZone: true }).parse(await c.req.json());
  return c.json(domainView(await updateDomain(c.env, c.get("db"), projectId, c.req.param("id"), body)));
});

appApi.delete("/domains/:id", async (c) => {
  await removeDomain(c.env, c.get("db"), project(c, "manageDomains"), c.req.param("id"));
  return c.json({ ok: true });
});

appApi.get("/zones", async (c) => {
  project(c, "manageDomains");
  const zones = await cf.listZones(cloudflareFromEnv(c.env));
  return c.json({ data: zones.map((z) => ({ id: z.id, name: z.name, status: z.status })) });
});

// Forwarding rules for received mail
appApi.get("/domains/:id/forwarding", async (c) => {
  const projectId = project(c);
  const domain = await getProjectDomain(c.get("db"), projectId, c.req.param("id"));
  const rules = await c.get("db").select().from(forwardingRules).where(eq(forwardingRules.domainId, domain.id)).orderBy(forwardingRules.createdAt);
  let verified = new Map<string, boolean>();
  try {
    const addresses = await cf.listDestinationAddresses(cloudflareFromEnv(c.env));
    verified = new Map(addresses.map((a) => [a.email.toLowerCase(), Boolean(a.verified)]));
  } catch {
    // Verification state is informational only.
  }
  return c.json({ data: rules.map((r) => ({ id: r.id, match: r.match, destination: r.destination, enabled: r.enabled, destinationVerified: verified.get(r.destination) ?? null })) });
});

appApi.post("/domains/:id/forwarding", async (c) => {
  const projectId = project(c, "manageDomains");
  const domain = await getProjectDomain(c.get("db"), projectId, c.req.param("id"));
  const body = z.object({ match: z.string(), destination: z.string() }).parse(await c.req.json());
  const rawMatch = body.match.trim().toLowerCase();
  const match = rawMatch === "*" ? "*" : rawMatch.includes("@") ? localPartOf(rawMatch) : rawMatch;
  if (!/^(\*|[a-z0-9._+-]{1,64})$/.test(match)) throw badRequest("Use a local part such as support, or * for every address.");
  const destination = body.destination.trim().toLowerCase();
  if (!isEmail(destination)) throw badRequest("Enter a valid destination address.");
  // Cloudflare only forwards to verified destination addresses; registering one sends a verification email.
  let destinationVerified: boolean | null = null;
  try {
    const api = cloudflareFromEnv(c.env);
    const existing = (await cf.listDestinationAddresses(api)).find((a) => a.email.toLowerCase() === destination);
    destinationVerified = existing ? Boolean(existing.verified) : (await cf.createDestinationAddress(api, destination), false);
  } catch (error) {
    throw new AppError(502, "cloudflare_error", `Could not register ${destination} with Cloudflare: ${messageOf(error)}`);
  }
  const id = newId("fwd");
  await c.get("db").insert(forwardingRules).values({ id, projectId, domainId: domain.id, match, destination });
  return c.json({ id, destinationVerified });
});

appApi.delete("/forwarding/:id", async (c) => {
  const projectId = project(c, "manageDomains");
  await c.get("db").delete(forwardingRules).where(and(eq(forwardingRules.id, c.req.param("id")), eq(forwardingRules.projectId, projectId)));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Sent emails
// ---------------------------------------------------------------------------

function emailSummary(row: typeof emails.$inferSelect) {
  return {
    id: row.id,
    from: row.from,
    to: parseJson<string[]>(row.to, []),
    subject: row.subject,
    lastEvent: row.lastEvent,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
  };
}

appApi.get("/emails", async (c) => {
  const projectId = project(c);
  const page = parsePageQuery(c.req.query(), 50);
  const filters: SQL[] = [eq(emails.projectId, projectId)];
  const parseBound = (name: "startAt" | "endBefore") => {
    const value = c.req.query(name);
    if (value === undefined) return undefined;
    if (!z.iso.datetime().safeParse(value).success) throw badRequest(`${name} must be an ISO UTC timestamp.`);
    return new Date(value);
  };
  const start = parseBound("startAt");
  const end = parseBound("endBefore");
  if (start && end && start >= end) throw badRequest("The end date must be after the start date.");
  if (start) filters.push(gte(emails.createdAt, start));
  if (end) filters.push(lt(emails.createdAt, end));
  const status = c.req.query("status");
  if (status) filters.push(eq(emails.lastEvent, status));
  const q = c.req.query("q")?.trim();
  if (q) filters.push(or(like(emails.subject, `%${q}%`), like(emails.to, `%${q}%`), like(emails.from, `%${q}%`), eq(emails.id, q))!);
  const result = await paginate(c.get("db"), emails, and(...filters), page);
  return c.json({ data: result.data.map(emailSummary), hasMore: result.has_more });
});

appApi.get("/emails/:id", async (c) => {
  const projectId = project(c);
  const db = c.get("db");
  const row = await db.query.emails.findFirst({ where: and(eq(emails.id, c.req.param("id")), eq(emails.projectId, projectId)) });
  if (!row) throw notFound("Email not found");
  const events = await db.select().from(emailEvents).where(eq(emailEvents.emailId, row.id)).orderBy(emailEvents.occurredAt, emailEvents.createdAt);
  let text: string | null = null;
  let attachments: { filename: string; contentType: string; size: number }[] = [];
  if (row.contentAvailable) {
    const object = await c.env.STORAGE.get(messageKey(row.projectId, row.id));
    if (object) {
      const message = await object.json<{ text?: string; attachments?: { filename: string; contentType: string; size: number }[] }>();
      text = message.text ?? null;
      attachments = (message.attachments ?? []).map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size }));
    }
  }
  const key = row.apiKeyId ? await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, row.apiKeyId) }) : null;
  return c.json({
    ...emailSummary(row),
    cc: parseJson<string[]>(row.cc, []),
    bcc: parseJson<string[]>(row.bcc, []),
    replyTo: parseJson<string[]>(row.replyTo, []),
    tags: parseJson<{ name: string; value: string }[]>(row.tags, []),
    hasHtml: row.hasHtml,
    text,
    attachments,
    contentAvailable: row.contentAvailable,
    providerMessageId: row.providerMessageId,
    openTracking: row.openTracking,
    clickTracking: row.clickTracking,
    error: row.errorCode ? { code: row.errorCode, message: row.errorMessage } : null,
    apiKeyName: key?.name ?? null,
    sentAt: row.sentAt?.toISOString() ?? null,
    events: events.map((e) => ({ id: e.id, type: e.type, recipient: e.recipient, data: parseJson<Record<string, unknown>>(e.data, {}), occurredAt: e.occurredAt.toISOString() })),
  });
});

appApi.get("/emails/:id/preview", async (c) => {
  const projectId = project(c);
  const row = await c.get("db").query.emails.findFirst({ where: and(eq(emails.id, c.req.param("id")), eq(emails.projectId, projectId)) });
  if (!row) throw notFound("Email not found");
  const object = row.contentAvailable ? await c.env.STORAGE.get(messageKey(row.projectId, row.id)) : null;
  const message = object ? await object.json<{ html?: string; text?: string }>() : null;
  const html = message?.html ?? (message?.text ? `<pre style="white-space:pre-wrap;font:14px/1.5 ui-monospace,monospace">${escapeHtml(message.text)}</pre>` : "<p style=\"font-family:sans-serif;color:#888\">The content of this email is no longer stored.</p>");
  return previewResponse(html, true);
});

appApi.post("/emails/send", async (c) => {
  const projectId = project(c, "sendTest");
  const body = await c.req.json();
  const message = await parseSendEmail(body);
  const [id] = await queueEmails(c.env, c.get("db"), { projectId, source: "dashboard" }, [message]);
  return c.json({ id });
});

// ---------------------------------------------------------------------------
// Received emails
// ---------------------------------------------------------------------------

appApi.get("/received", async (c) => {
  const projectId = project(c);
  const page = parsePageQuery(c.req.query(), 50);
  const filters: SQL[] = [eq(receivedEmails.projectId, projectId)];
  const q = c.req.query("q")?.trim();
  if (q) filters.push(or(like(receivedEmails.subject, `%${q}%`), like(receivedEmails.from, `%${q}%`), like(receivedEmails.receivedFor, `%${q}%`))!);
  const domainId = c.req.query("domain");
  if (domainId) filters.push(eq(receivedEmails.domainId, domainId));
  const result = await paginate(c.get("db"), receivedEmails, and(...filters), page);
  return c.json({
    data: result.data.map((r) => ({ id: r.id, from: r.from, receivedFor: r.receivedFor, subject: r.subject, snippet: r.snippet, attachmentCount: parseJson<unknown[]>(r.attachments, []).length, createdAt: r.createdAt.toISOString() })),
    hasMore: result.has_more,
  });
});

appApi.get("/received/:id", async (c) => {
  const row = await findReceived(c);
  const text = row.hasText && row.contentAvailable ? await c.env.STORAGE.get(receivedKey(row.projectId, row.id, "body.txt")).then((o) => o?.text() ?? null) : null;
  return c.json({
    id: row.id,
    from: row.from,
    envelopeFrom: row.envelopeFrom,
    receivedFor: row.receivedFor,
    to: parseJson<string[]>(row.to, []),
    cc: parseJson<string[]>(row.cc, []),
    replyTo: parseJson<string[]>(row.replyTo, []),
    subject: row.subject,
    messageId: row.messageId,
    headers: parseJson<Record<string, string>>(row.headers, {}),
    attachments: parseJson<StoredAttachment[]>(row.attachments, []),
    forwardedTo: parseJson<string[]>(row.forwardedTo, []),
    size: row.size,
    hasHtml: row.hasHtml,
    text,
    contentAvailable: row.contentAvailable,
    createdAt: row.createdAt.toISOString(),
  });
});

appApi.get("/received/:id/preview", async (c) => {
  const row = await findReceived(c);
  const html = row.hasHtml && row.contentAvailable ? await c.env.STORAGE.get(receivedKey(row.projectId, row.id, "body.html")).then((o) => o?.text() ?? null) : null;
  const text = !html && row.hasText && row.contentAvailable ? await c.env.STORAGE.get(receivedKey(row.projectId, row.id, "body.txt")).then((o) => o?.text() ?? null) : null;
  const content = html ?? (text ? `<pre style="white-space:pre-wrap;font:14px/1.5 ui-monospace,monospace">${escapeHtml(text)}</pre>` : "<p style=\"font-family:sans-serif;color:#888\">No content.</p>");
  // Inbound mail is untrusted: remote images stay blocked unless the viewer opts in.
  return previewResponse(content, c.req.query("images") === "1");
});

appApi.get("/received/:id/attachments/:attachmentId", async (c) => {
  const row = await findReceived(c);
  const attachment = parseJson<StoredAttachment[]>(row.attachments, []).find((a) => a.id === c.req.param("attachmentId"));
  if (!attachment) throw notFound("Attachment not found");
  const object = await c.env.STORAGE.get(receivedKey(row.projectId, row.id, `attachments/${attachment.id}`));
  if (!object) throw notFound("Attachment content is no longer stored.");
  return new Response(object.body, { headers: downloadHeaders(attachment.content_type, attachment.filename ?? "attachment") });
});

appApi.get("/received/:id/raw", async (c) => {
  const row = await findReceived(c);
  const object = await c.env.STORAGE.get(receivedKey(row.projectId, row.id, "raw.eml"));
  if (!object) throw notFound("The raw message is no longer stored.");
  return new Response(object.body, { headers: downloadHeaders("message/rfc822", `${row.id}.eml`) });
});

async function findReceived(c: Ctx) {
  const projectId = project(c);
  const row = await c.get("db").query.receivedEmails.findFirst({ where: and(eq(receivedEmails.id, c.req.param("id")!), eq(receivedEmails.projectId, projectId)) });
  if (!row) throw notFound("Email not found");
  return row;
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

appApi.get("/api-keys", async (c) => {
  const projectId = project(c);
  const db = c.get("db");
  const rows = await db.select().from(apiKeys).where(eq(apiKeys.projectId, projectId)).orderBy(desc(apiKeys.createdAt));
  const domainNames = new Map((await db.select({ id: domains.id, name: domains.name }).from(domains).where(eq(domains.projectId, projectId))).map((d) => [d.id, d.name]));
  const creators = new Map((rows.length ? await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, rows.map((r) => r.createdBy).filter((v): v is string => Boolean(v)).concat(["-"]))) : []).map((u) => [u.id, u.email]));
  return c.json({
    data: rows.map((k) => ({ id: k.id, name: k.name, tokenPrefix: k.tokenPrefix, permission: k.permission, domain: k.domainId ? domainNames.get(k.domainId) ?? null : null, createdBy: k.createdBy ? creators.get(k.createdBy) ?? null : "API", createdAt: k.createdAt.toISOString(), lastUsedAt: k.lastUsedAt?.toISOString() ?? null })),
  });
});

appApi.post("/api-keys", async (c) => {
  const projectId = project(c, "manageApiKeys");
  const body = z.object({ name: z.string(), permission: z.enum(["full_access", "sending_access"]), domainId: z.string().nullable().optional() }).parse(await c.req.json());
  if (body.permission === "full_access" && c.get("role") === "developer") throw forbidden("Developers can create sending-only keys. Ask an admin for a full access key.");
  return c.json(await createApiKey(c.get("db"), projectId, body, c.get("user").id));
});

appApi.delete("/api-keys/:id", async (c) => {
  const projectId = project(c, "manageApiKeys");
  await c.get("db").delete(apiKeys).where(and(eq(apiKeys.id, c.req.param("id")), eq(apiKeys.projectId, projectId)));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

appApi.get("/webhooks", async (c) => {
  const projectId = project(c);
  const db = c.get("db");
  const rows = await db.select().from(webhooks).where(eq(webhooks.projectId, projectId)).orderBy(desc(webhooks.createdAt));
  const since = new Date(Date.now() - 86_400_000);
  const stats = await db.select({ webhookId: webhookDeliveries.webhookId, status: webhookDeliveries.status, count: sql<number>`count(*)` }).from(webhookDeliveries).where(and(eq(webhookDeliveries.projectId, projectId), gte(webhookDeliveries.createdAt, since))).groupBy(webhookDeliveries.webhookId, webhookDeliveries.status);
  return c.json({
    data: rows.map((w) => ({
      id: w.id, endpoint: w.endpoint, events: parseJson<string[]>(w.events, []), status: w.status, createdAt: w.createdAt.toISOString(),
      last24h: Object.fromEntries(stats.filter((s) => s.webhookId === w.id).map((s) => [s.status, Number(s.count)])),
    })),
  });
});

const webhookInput = z.object({ endpoint: z.string(), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Select at least one event.") });

appApi.post("/webhooks", async (c) => {
  const projectId = project(c, "manageWebhooks");
  const body = webhookInput.parse(await c.req.json());
  const id = crypto.randomUUID();
  const secret = generateSigningSecret();
  await c.get("db").insert(webhooks).values({ id, projectId, endpoint: validateWebhookEndpoint(c.env, body.endpoint), events: JSON.stringify([...new Set(body.events)]), signingSecret: await encryptSecret(c.env, secret) });
  return c.json({ id, signingSecret: secret });
});

appApi.patch("/webhooks/:id", async (c) => {
  const hook = await findWebhook(c, "manageWebhooks");
  const body = webhookInput.partial().extend({ status: z.enum(["enabled", "disabled"]).optional() }).parse(await c.req.json());
  await c.get("db").update(webhooks).set({
    ...(body.endpoint ? { endpoint: validateWebhookEndpoint(c.env, body.endpoint) } : {}),
    ...(body.events ? { events: JSON.stringify([...new Set(body.events)]) } : {}),
    ...(body.status ? { status: body.status } : {}),
  }).where(eq(webhooks.id, hook.id));
  return c.json({ ok: true });
});

appApi.delete("/webhooks/:id", async (c) => {
  const hook = await findWebhook(c, "manageWebhooks");
  await c.get("db").delete(webhooks).where(eq(webhooks.id, hook.id));
  return c.json({ ok: true });
});

appApi.get("/webhooks/:id/secret", async (c) => {
  const hook = await findWebhook(c, "manageWebhooks");
  return c.json({ signingSecret: await decryptSecret(c.env, hook.signingSecret) });
});

appApi.post("/webhooks/:id/test", async (c) => {
  const hook = await findWebhook(c, "manageWebhooks");
  return c.json({ id: await sendTestEvent(c.env, c.get("db"), hook.projectId, hook.id) });
});

appApi.get("/webhooks/:id/deliveries", async (c) => {
  const hook = await findWebhook(c, "read");
  const page = parsePageQuery(c.req.query(), 50);
  const result = await paginate(c.get("db"), webhookDeliveries, eq(webhookDeliveries.webhookId, hook.id), page);
  return c.json({
    data: result.data.map((d) => ({ id: d.id, eventType: d.eventType, status: d.status, attempts: d.attempts, responseStatus: d.responseStatus, responseBody: d.responseBody, error: d.error, payload: parseJson<unknown>(d.payload, null), createdAt: d.createdAt.toISOString(), lastAttemptAt: d.lastAttemptAt?.toISOString() ?? null })),
    hasMore: result.has_more,
  });
});

appApi.post("/webhook-deliveries/:id/retry", async (c) => {
  await retryDelivery(c.env, c.get("db"), project(c, "manageWebhooks"), c.req.param("id"));
  return c.json({ ok: true });
});

async function findWebhook(c: Ctx, permission: Permission) {
  const projectId = project(c, permission);
  const hook = await c.get("db").query.webhooks.findFirst({ where: and(eq(webhooks.id, c.req.param("id")!), eq(webhooks.projectId, projectId)) });
  if (!hook) throw notFound("Webhook not found");
  return hook;
}

// ---------------------------------------------------------------------------
// Logs and suppressions
// ---------------------------------------------------------------------------

appApi.get("/logs", async (c) => {
  const projectId = project(c);
  const page = parsePageQuery(c.req.query(), 50);
  const filters: SQL[] = [eq(apiLogs.projectId, projectId)];
  const status = c.req.query("status");
  if (status === "success") filters.push(sql`${apiLogs.statusCode} < 400`);
  if (status === "error") filters.push(sql`${apiLogs.statusCode} >= 400`);
  const result = await paginate(c.get("db"), apiLogs, and(...filters), page);
  const keyNames = new Map((await c.get("db").select({ id: apiKeys.id, name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.projectId, projectId))).map((k) => [k.id, k.name]));
  return c.json({
    data: result.data.map((l) => ({ id: l.id, method: l.method, path: l.path, statusCode: l.statusCode, durationMs: l.durationMs, userAgent: l.userAgent, apiKeyName: l.apiKeyId ? keyNames.get(l.apiKeyId) ?? "Deleted key" : null, requestBody: l.requestBody, responseBody: l.responseBody, createdAt: l.createdAt.toISOString() })),
    hasMore: result.has_more,
  });
});

appApi.get("/suppressions", async (c) => {
  const projectId = project(c);
  const page = parsePageQuery(c.req.query(), 50);
  const filters: SQL[] = [eq(suppressions.projectId, projectId)];
  const q = c.req.query("q")?.trim().toLowerCase();
  if (q) filters.push(like(suppressions.email, `%${q}%`));
  const result = await paginate(c.get("db"), suppressions, and(...filters), page);
  return c.json({ data: result.data.map((s) => ({ id: s.id, email: s.email, origin: s.origin, sourceId: s.sourceId, createdAt: s.createdAt.toISOString() })), hasMore: result.has_more });
});

appApi.post("/suppressions", async (c) => {
  const projectId = project(c, "manageSuppressions");
  const body = z.object({ email: z.string() }).parse(await c.req.json());
  const email = body.email.trim().toLowerCase();
  if (!isEmail(email)) throw badRequest("Enter a valid email address.");
  return c.json({ id: await addSuppression(c.get("db"), projectId, email) });
});

appApi.delete("/suppressions/:id", async (c) => {
  const projectId = project(c, "manageSuppressions");
  await c.get("db").delete(suppressions).where(and(eq(suppressions.id, c.req.param("id")), eq(suppressions.projectId, projectId)));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Instance settings (admins)
// ---------------------------------------------------------------------------

appApi.get("/instance", async (c) => {
  requireAdmin(c);
  const db = c.get("db");
  const verifiedSenders = await db.select({ name: domains.name }).from(domains).where(and(eq(domains.sendingEnabled, true), eq(domains.sendingStatus, "verified")));
  const [sessionCount] = await db.select({ count: sql<number>`count(*)` }).from(sessions).where(eq(sessions.userId, c.get("user").id));
  return c.json({
    systemSender: await auth.getSetting(db, "system_sender"),
    verifiedDomains: verifiedSenders.map((d) => d.name),
    cloudflareConfigured: Boolean(c.env.CLOUDFLARE_ACCOUNT_ID && c.env.CLOUDFLARE_API_TOKEN),
    appUrl: c.env.APP_URL,
    apiUrl: c.env.API_URL,
    workerName: c.env.WORKER_NAME,
    eventsQueue: c.env.EVENTS_QUEUE_NAME,
    sessions: Number(sessionCount?.count ?? 0),
  });
});

appApi.put("/instance", async (c) => {
  requireAdmin(c);
  const body = z.object({ systemSender: z.string().nullable() }).parse(await c.req.json());
  if (body.systemSender) {
    const address = parseAddress(body.systemSender);
    if (!address) throw badRequest("Use the format Name <address@domain> or address@domain.");
    const domain = await c.get("db").query.domains.findFirst({ where: and(eq(domains.name, address.email.split("@")[1]!.toLowerCase()), eq(domains.sendingStatus, "verified")) });
    if (!domain) throw badRequest("The sender must use a verified sending domain.");
  }
  await auth.setSetting(c.get("db"), "system_sender", body.systemSender?.trim() || null);
  return c.json({ ok: true });
});

appApi.post("/instance/test-email", async (c) => {
  requireAdmin(c);
  await auth.sendSystemEmail(c.env, c.get("db"), c.get("user").email, "CFMailOS test email", auth.signInHtml(c.env.APP_URL, "It works", "Sign-in emails from this CFMailOS instance are being delivered."), "Sign-in emails from this CFMailOS instance are being delivered.");
  return c.json({ ok: true });
});

appApi.get("/instance/cloudflare-check", async (c) => {
  requireAdmin(c);
  const api = cloudflareFromEnv(c.env);
  const checks: { name: string; permission: string; ok: boolean; message?: string }[] = [];
  const run = async (name: string, permission: string, fn: () => Promise<string | void>) => {
    try {
      const message = await fn();
      checks.push({ name, permission, ok: true, ...(message ? { message } : {}) });
    } catch (error) {
      checks.push({ name, permission, ok: false, message: messageOf(error) });
    }
  };
  await run("API token is valid", "—", async () => {
    const result = await cf.verifyToken(api);
    if (result.status !== "active") throw new Error(`Token status is ${result.status}`);
  });
  let zoneId: string | undefined;
  await run("Read zones", "Zone · Zone · Read", async () => {
    const zones = await cf.listZones(api);
    const firstDomain = await c.get("db").query.domains.findFirst();
    zoneId = firstDomain?.zoneId ?? zones.find((z) => z.status === "active")?.id;
    return `${zones.length} zone${zones.length === 1 ? "" : "s"} found`;
  });
  await run("Find the delivery events queue", "Account · Queues · Edit", async () => {
    const queue = await cf.findQueue(api, c.env.EVENTS_QUEUE_NAME);
    if (!queue) throw new Error(`Queue ${c.env.EVENTS_QUEUE_NAME} not found. Deploy the Worker first.`);
  });
  await run("Manage event subscriptions", "Account · Queues · Edit", async () => {
    await cf.listEventSubscriptions(api);
  });
  await run("Manage forwarding destinations", "Account · Email Routing Addresses · Edit", async () => {
    await cf.listDestinationAddresses(api);
  });
  if (zoneId) {
    const id = zoneId;
    await run("Manage sending domains", "Zone · Email Sending · Edit", async () => {
      await cf.listSendingDomains(api, id);
    });
    await run("Manage DNS records", "Zone · DNS · Edit", async () => {
      await cf.listDnsRecords(api, id, { type: "MX" });
    });
    await run("Manage Email Routing rules", "Zone · Email Routing Rules · Edit", async () => {
      await cf.getCatchAll(api, id);
    });
    await run("Read Email Routing settings", "Zone · Zone Settings · Edit", async () => {
      await cf.getRoutingSettings(api, id);
    });
  }
  return c.json({ checks });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

/** Email HTML rendered inside a sandboxed iframe: no scripts, forms or navigation. */
function previewResponse(html: string, allowRemoteImages: boolean): Response {
  const img = allowRemoteImages ? "img-src data: https: http:" : "img-src data:";
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; ${img}; style-src 'unsafe-inline' https:; font-src data: https:; script-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "private, no-store",
    },
  });
}

function downloadHeaders(contentType: string, filename: string): HeadersInit {
  return {
    "content-type": contentType,
    "content-disposition": contentDisposition("attachment", filename),
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  };
}
