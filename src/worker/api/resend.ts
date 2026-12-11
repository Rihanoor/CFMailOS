import { and, eq, inArray, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { WEBHOOK_EVENTS } from "../../shared/types";
import { getDb, type Db } from "../db/client";
import { apiKeys, apiLogs, domains, emails, idempotencyKeys, receivedEmails, suppressions, webhooks } from "../db/schema";
import { isEmail } from "../lib/address";
import { newId, sha256Hex } from "../lib/crypto";
import { AppError, badRequest, notFound, toAppError } from "../lib/errors";
import { parsePageQuery } from "../lib/pagination";
import { paginate } from "../db/paginate";
import { authenticateApiKey, createApiKey, touchApiKey, type ApiKeyRow } from "../services/api-keys";
import { addDomain, getProjectDomain, removeDomain, syncDomain, updateDomain } from "../services/domains";
import { parseSendEmail, type NormalizedEmail } from "../services/email-input";
import { messageKey, queueEmails } from "../services/emails";
import { signedDownloadUrl } from "../services/files";
import { receivedKey, type StoredAttachment } from "../services/inbound";
import { encryptSecret, decryptSecret, generateSigningSecret, validateWebhookEndpoint } from "../services/webhooks";
import { domainDetail, domainSummary, emailDetail, emailListItem, receivedListItem, suppressionItem, webhookSummary } from "./serialize";

/**
 * Resend-compatible REST API. Paths, bodies, responses and error shapes follow
 * https://resend.com/docs/api-reference so the official SDKs work by changing
 * only the base URL and the API key.
 */

type Vars = { db: Db; key: ApiKeyRow; requestBody: string | null };
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;

export const resendApi = new Hono<{ Bindings: Env; Variables: Vars }>();

const SENDING_ROUTES = new Set(["POST /emails", "POST /emails/batch"]);

resendApi.onError((error, c) => errorResponse(c, error));
resendApi.notFound((c) => errorResponse(c, new AppError(404, "not_found", "This endpoint is not supported by CFMailOS.")));

resendApi.use("*", async (c, next) => {
  const started = Date.now();
  const db = getDb(c.env);
  c.set("db", db);
  const key = await authenticateApiKey(db, c.req.header("authorization"));
  c.set("key", key);
  const routeKey = `${c.req.method} ${c.req.path.replace(/\/$/, "")}`;
  if (key.permission === "sending_access" && !SENDING_ROUTES.has(routeKey)) {
    throw new AppError(401, "restricted_api_key", "This API key is restricted to only send emails.");
  }
  const body = ["POST", "PATCH", "PUT"].includes(c.req.method) ? await c.req.text() : null;
  c.set("requestBody", body);
  await next();
  c.executionCtx.waitUntil(logRequest(c, db, key, started));
  c.executionCtx.waitUntil(touchApiKey(db, key));
});

async function logRequest(c: Ctx, db: Db, key: ApiKeyRow, started: number): Promise<void> {
  try {
    const responseText = await c.res.clone().text();
    await db.insert(apiLogs).values({
      id: newId("log"),
      projectId: key.projectId,
      apiKeyId: key.id,
      method: c.req.method,
      path: c.req.path,
      statusCode: c.res.status,
      durationMs: Date.now() - started,
      userAgent: c.req.header("user-agent")?.slice(0, 300) ?? null,
      requestBody: redactBody(c.get("requestBody")),
      responseBody: redactResponse(responseText),
    });
  } catch (error) {
    console.error(JSON.stringify({ message: "api log failed", error: String(error) }));
  }
}

/** Keeps request logs useful without storing attachment bytes or huge bodies. */
function redactBody(body: string | null): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as unknown;
    const strip = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(strip);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "content" && (typeof v === "string" || typeof v === "object") ? "[redacted]" : k === "html" && typeof v === "string" && v.length > 2000 ? `${v.slice(0, 2000)}…` : strip(v)]));
      }
      return value;
    };
    return JSON.stringify(strip(parsed)).slice(0, 8000);
  } catch {
    return body.slice(0, 2000);
  }
}

function redactResponse(text: string): string {
  // Never log freshly created secrets.
  return text.replace(/"(token|signing_secret)":"[^"]+"/g, '"$1":"[redacted]"').slice(0, 4000);
}

function errorResponse(c: Ctx, error: unknown): Response {
  const appError = toAppError(error);
  return c.json({ statusCode: appError.status, name: appError.name, message: appError.message }, appError.status as 400);
}

function jsonBody(c: Ctx): unknown {
  const raw = c.get("requestBody");
  if (!raw) throw badRequest("Request body must be valid JSON.");
  return JSON.parse(raw) as unknown;
}

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------

resendApi.post("/emails", async (c) => {
  const key = c.get("key");
  return withIdempotency(c, async () => {
    const message = await parseSendEmail(jsonBody(c));
    const [id] = await queueEmails(c.env, c.get("db"), { projectId: key.projectId, apiKeyId: key.id, restrictDomainId: key.domainId, source: "api" }, [message]);
    return { id };
  });
});

resendApi.post("/emails/batch", async (c) => {
  const key = c.get("key");
  return withIdempotency(c, async () => {
    const body = jsonBody(c);
    if (!Array.isArray(body)) throw badRequest("The request body must be an array of emails.");
    if (body.length === 0 || body.length > 100) throw badRequest("A batch must contain between 1 and 100 emails.");
    const permissive = c.req.header("x-batch-validation") === "permissive";
    const parsed: { index: number; message: NormalizedEmail }[] = [];
    const errors: { index: number; message: string }[] = [];
    for (const [index, item] of body.entries()) {
      try {
        parsed.push({ index, message: await parseSendEmail(item, { batch: true }) });
      } catch (error) {
        const appError = toAppError(error);
        if (!permissive) throw new AppError(appError.status, appError.name, `Email at index ${index}: ${appError.message}`);
        errors.push({ index, message: appError.message });
      }
    }
    const ctx = { projectId: key.projectId, apiKeyId: key.id, restrictDomainId: key.domainId, source: "api" as const };
    let ids: string[] = [];
    if (permissive) {
      // Domain problems affect single emails, not the whole batch.
      for (const item of parsed) {
        try {
          ids.push(...(await queueEmails(c.env, c.get("db"), ctx, [item.message])));
        } catch (error) {
          errors.push({ index: item.index, message: toAppError(error).message });
        }
      }
      errors.sort((a, b) => a.index - b.index);
      return { data: ids.map((id) => ({ id })), errors };
    }
    ids = await queueEmails(c.env, c.get("db"), ctx, parsed.map((item) => item.message));
    return { data: ids.map((id) => ({ id })) };
  });
});

resendApi.get("/emails", async (c) => {
  const key = c.get("key");
  const page = parsePageQuery(c.req.query());
  const result = await paginate(c.get("db"), emails, eq(emails.projectId, key.projectId), page);
  return c.json({ object: "list", has_more: result.has_more, data: result.data.map(emailListItem) });
});

// Receiving routes must be registered before /emails/:id.
resendApi.get("/emails/receiving", async (c) => {
  const key = c.get("key");
  const page = parsePageQuery(c.req.query());
  const filters: SQL[] = [eq(receivedEmails.projectId, key.projectId)];
  const to = c.req.queries("to")?.flatMap((value) => value.split(",")).map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (to?.length) filters.push(inArray(receivedEmails.receivedFor, to.slice(0, 20)));
  const result = await paginate(c.get("db"), receivedEmails, and(...filters)!, page);
  return c.json({ object: "list", has_more: result.has_more, data: result.data.map(receivedListItem) });
});

resendApi.get("/emails/receiving/:id", async (c) => {
  const row = await findReceived(c);
  const [html, text] = await Promise.all([
    row.hasHtml && row.contentAvailable ? c.env.STORAGE.get(receivedKey(row.projectId, row.id, "body.html")).then((o) => o?.text() ?? null) : null,
    row.hasText && row.contentAvailable ? c.env.STORAGE.get(receivedKey(row.projectId, row.id, "body.txt")).then((o) => o?.text() ?? null) : null,
  ]);
  const attachments = JSON.parse(row.attachments) as StoredAttachment[];
  const finalHtml = html && c.req.query("html_format") !== "cid" ? await inlineCidImages(c.env, row.projectId, row.id, html, attachments) : html;
  const raw = row.contentAvailable ? await signedDownloadUrl(c.env, receivedKey(row.projectId, row.id, "raw.eml"), `${row.id}.eml`) : null;
  return c.json({
    object: "email",
    ...receivedListItem(row),
    html: finalHtml,
    text,
    headers: JSON.parse(row.headers) as Record<string, string>,
    raw: raw ? { download_url: raw.url, expires_at: raw.expiresAt.toISOString() } : null,
  });
});

resendApi.get("/emails/receiving/:id/attachments", async (c) => {
  const row = await findReceived(c);
  const items = await Promise.all((JSON.parse(row.attachments) as StoredAttachment[]).map((a) => attachmentData(c.env, row, a)));
  return c.json({ object: "list", has_more: false, data: items });
});

resendApi.get("/emails/receiving/:id/attachments/:attachmentId", async (c) => {
  const row = await findReceived(c);
  const attachment = (JSON.parse(row.attachments) as StoredAttachment[]).find((a) => a.id === c.req.param("attachmentId"));
  if (!attachment) throw notFound("Attachment not found");
  return c.json({ object: "attachment", ...(await attachmentData(c.env, row, attachment)) });
});

resendApi.get("/emails/:id", async (c) => {
  const key = c.get("key");
  const row = await c.get("db").query.emails.findFirst({ where: and(eq(emails.id, c.req.param("id")), eq(emails.projectId, key.projectId)) });
  if (!row) throw notFound("Email not found");
  let body: { html?: string; text?: string } = {};
  if (row.contentAvailable) {
    const object = await c.env.STORAGE.get(messageKey(row.projectId, row.id));
    if (object) body = await object.json<{ html?: string; text?: string }>();
  }
  return c.json(emailDetail(row, body));
});

resendApi.patch("/emails/:id", () => {
  throw badRequest("Scheduled sending is not supported by this CFMailOS instance, so there is nothing to update.", "invalid_parameter");
});
resendApi.post("/emails/:id/cancel", () => {
  throw badRequest("Scheduled sending is not supported by this CFMailOS instance, so there is nothing to cancel.", "invalid_parameter");
});

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

const createDomainSchema = z.object({
  name: z.string({ error: "Missing `name` field." }),
  region: z.string().optional(),
  custom_return_path: z.string().optional(),
  open_tracking: z.boolean().optional(),
  click_tracking: z.boolean().optional(),
  tls: z.string().optional(),
  capabilities: z.object({ sending: z.enum(["enabled", "disabled"]).optional(), receiving: z.enum(["enabled", "disabled"]).optional() }).optional(),
});

resendApi.post("/domains", async (c) => {
  const key = c.get("key");
  const body = createDomainSchema.parse(jsonBody(c));
  const domain = await addDomain(c.env, c.get("db"), key.projectId, {
    name: body.name,
    sending: body.capabilities?.sending !== "disabled",
    receiving: body.capabilities?.receiving === "enabled",
    openTracking: body.open_tracking,
    clickTracking: body.click_tracking,
  });
  const { object: _object, ...detail } = domainDetail(domain);
  return c.json(detail);
});

resendApi.get("/domains", async (c) => {
  const key = c.get("key");
  const page = parsePageQuery(c.req.query(), 100);
  const result = await paginate(c.get("db"), domains, eq(domains.projectId, key.projectId), page);
  return c.json({ object: "list", has_more: result.has_more, data: result.data.map(domainSummary) });
});

resendApi.get("/domains/:id", async (c) => {
  const domain = await getProjectDomain(c.get("db"), c.get("key").projectId, c.req.param("id"));
  return c.json(domainDetail(domain));
});

resendApi.patch("/domains/:id", async (c) => {
  const key = c.get("key");
  const body = z.object({
    open_tracking: z.boolean().optional(),
    click_tracking: z.boolean().optional(),
    tls: z.string().optional(),
    capabilities: z.object({ sending: z.enum(["enabled", "disabled"]).optional(), receiving: z.enum(["enabled", "disabled"]).optional() }).optional(),
  }).parse(jsonBody(c));
  const domain = await updateDomain(c.env, c.get("db"), key.projectId, c.req.param("id"), {
    openTracking: body.open_tracking,
    clickTracking: body.click_tracking,
    sending: body.capabilities?.sending === undefined ? undefined : body.capabilities.sending === "enabled",
    receiving: body.capabilities?.receiving === undefined ? undefined : body.capabilities.receiving === "enabled",
  });
  return c.json({ object: "domain", id: domain.id });
});

resendApi.post("/domains/:id/verify", async (c) => {
  const key = c.get("key");
  const domain = await getProjectDomain(c.get("db"), key.projectId, c.req.param("id"));
  await syncDomain(c.env, c.get("db"), domain.id, { repair: true });
  return c.json({ object: "domain", id: domain.id });
});

resendApi.delete("/domains/:id", async (c) => {
  const key = c.get("key");
  const id = c.req.param("id");
  await removeDomain(c.env, c.get("db"), key.projectId, id);
  return c.json({ object: "domain", id, deleted: true });
});

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

resendApi.post("/api-keys", async (c) => {
  const key = c.get("key");
  const body = z.object({ name: z.string({ error: "Missing `name` field." }), permission: z.enum(["full_access", "sending_access"]).optional(), domain_id: z.string().optional() }).parse(jsonBody(c));
  const created = await createApiKey(c.get("db"), key.projectId, { name: body.name, permission: body.permission, domainId: body.domain_id }, null);
  return c.json({ id: created.id, token: created.token });
});

resendApi.get("/api-keys", async (c) => {
  const key = c.get("key");
  const page = parsePageQuery(c.req.query(), 100);
  const result = await paginate(c.get("db"), apiKeys, eq(apiKeys.projectId, key.projectId), page);
  return c.json({ object: "list", has_more: result.has_more, data: result.data.map((k) => ({ id: k.id, name: k.name, created_at: k.createdAt.toISOString(), last_used_at: k.lastUsedAt?.toISOString() ?? null })) });
});

resendApi.patch("/api-keys/:id", async (c) => {
  const key = c.get("key");
  const body = z.object({ name: z.string().min(1).max(50) }).parse(jsonBody(c));
  const [updated] = await c.get("db").update(apiKeys).set({ name: body.name.trim() }).where(and(eq(apiKeys.id, c.req.param("id")), eq(apiKeys.projectId, key.projectId))).returning({ id: apiKeys.id });
  if (!updated) throw notFound("API key not found");
  return c.json({ object: "api_key", id: updated.id });
});

resendApi.delete("/api-keys/:id", async (c) => {
  const key = c.get("key");
  const [deleted] = await c.get("db").delete(apiKeys).where(and(eq(apiKeys.id, c.req.param("id")), eq(apiKeys.projectId, key.projectId))).returning({ id: apiKeys.id });
  if (!deleted) throw notFound("API key not found");
  return c.json({ object: "api_key", id: deleted.id, deleted: true });
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

const eventsSchema = z.array(z.enum(WEBHOOK_EVENTS, { error: "Unsupported webhook event." })).min(1, "Select at least one event.");

resendApi.post("/webhooks", async (c) => {
  const key = c.get("key");
  const body = z.object({ endpoint: z.string({ error: "Missing `endpoint` field." }), events: eventsSchema }).parse(jsonBody(c));
  const id = crypto.randomUUID();
  const secret = generateSigningSecret();
  await c.get("db").insert(webhooks).values({ id, projectId: key.projectId, endpoint: validateWebhookEndpoint(c.env, body.endpoint), events: JSON.stringify([...new Set(body.events)]), signingSecret: await encryptSecret(c.env, secret) });
  return c.json({ object: "webhook", id, signing_secret: secret });
});

resendApi.get("/webhooks", async (c) => {
  const key = c.get("key");
  const page = parsePageQuery(c.req.query(), 100);
  const result = await paginate(c.get("db"), webhooks, eq(webhooks.projectId, key.projectId), page);
  return c.json({ object: "list", has_more: result.has_more, data: result.data.map(webhookSummary) });
});

resendApi.get("/webhooks/:id", async (c) => {
  const hook = await findWebhook(c);
  return c.json({ object: "webhook", ...webhookSummary(hook), signing_secret: await decryptSecret(c.env, hook.signingSecret) });
});

resendApi.patch("/webhooks/:id", async (c) => {
  const hook = await findWebhook(c);
  const body = z.object({ endpoint: z.string().optional(), events: eventsSchema.optional(), status: z.enum(["enabled", "disabled"]).optional() }).parse(jsonBody(c));
  await c.get("db").update(webhooks).set({
    ...(body.endpoint ? { endpoint: validateWebhookEndpoint(c.env, body.endpoint) } : {}),
    ...(body.events ? { events: JSON.stringify([...new Set(body.events)]) } : {}),
    ...(body.status ? { status: body.status } : {}),
  }).where(eq(webhooks.id, hook.id));
  return c.json({ object: "webhook", id: hook.id });
});

resendApi.post("/webhooks/:id/signing-secret/rotate", async (c) => {
  const hook = await findWebhook(c);
  const secret = generateSigningSecret();
  await c.get("db").update(webhooks).set({ signingSecret: await encryptSecret(c.env, secret) }).where(eq(webhooks.id, hook.id));
  return c.json({ object: "webhook", id: hook.id, signing_secret: secret });
});

resendApi.delete("/webhooks/:id", async (c) => {
  const hook = await findWebhook(c);
  await c.get("db").delete(webhooks).where(eq(webhooks.id, hook.id));
  return c.json({ object: "webhook", id: hook.id, deleted: true });
});

// ---------------------------------------------------------------------------
// Suppressions
// ---------------------------------------------------------------------------

resendApi.get("/suppressions", async (c) => {
  const key = c.get("key");
  const page = parsePageQuery(c.req.query());
  const origin = c.req.query("origin");
  const filters: SQL[] = [eq(suppressions.projectId, key.projectId)];
  if (origin === "bounce" || origin === "complaint" || origin === "manual") filters.push(eq(suppressions.origin, origin));
  const result = await paginate(c.get("db"), suppressions, and(...filters)!, page);
  return c.json({ object: "list", has_more: result.has_more, data: result.data.map(suppressionItem) });
});

resendApi.get("/suppressions/:idOrEmail", async (c) => {
  const row = await findSuppression(c);
  return c.json({ object: "suppression", ...suppressionItem(row) });
});

resendApi.post("/suppressions", async (c) => {
  const key = c.get("key");
  const body = z.object({ email: z.string({ error: "Missing `email` field." }) }).parse(jsonBody(c));
  const email = body.email.trim().toLowerCase();
  if (!isEmail(email)) throw badRequest("Invalid `email` field.");
  const id = await addSuppression(c.get("db"), key.projectId, email);
  return c.json({ object: "suppression", id });
});

resendApi.delete("/suppressions/:idOrEmail", async (c) => {
  const row = await findSuppression(c);
  await c.get("db").delete(suppressions).where(eq(suppressions.id, row.id));
  return c.json({ object: "suppression", id: row.id, deleted: true });
});

export async function addSuppression(db: Db, projectId: string, email: string): Promise<string> {
  const existing = await db.query.suppressions.findFirst({ where: and(eq(suppressions.projectId, projectId), eq(suppressions.email, email)) });
  if (existing) return existing.id;
  const id = crypto.randomUUID();
  await db.insert(suppressions).values({ id, projectId, email, origin: "manual" });
  return id;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function findReceived(c: Ctx) {
  const row = await c.get("db").query.receivedEmails.findFirst({ where: and(eq(receivedEmails.id, c.req.param("id")!), eq(receivedEmails.projectId, c.get("key").projectId)) });
  if (!row) throw notFound("Email not found");
  return row;
}

async function findWebhook(c: Ctx) {
  const hook = await c.get("db").query.webhooks.findFirst({ where: and(eq(webhooks.id, c.req.param("id")!), eq(webhooks.projectId, c.get("key").projectId)) });
  if (!hook) throw notFound("Webhook not found");
  return hook;
}

async function findSuppression(c: Ctx) {
  const value = decodeURIComponent(c.req.param("idOrEmail")!).toLowerCase();
  const projectId = c.get("key").projectId;
  const row = await c.get("db").query.suppressions.findFirst({ where: and(eq(suppressions.projectId, projectId), value.includes("@") ? eq(suppressions.email, value) : eq(suppressions.id, value)) });
  if (!row) throw notFound("Suppression not found");
  return row;
}

async function attachmentData(env: Env, row: typeof receivedEmails.$inferSelect, attachment: StoredAttachment) {
  const filename = attachment.filename ?? `attachment-${attachment.id}`;
  const link = await signedDownloadUrl(env, receivedKey(row.projectId, row.id, `attachments/${attachment.id}`), filename);
  return {
    id: attachment.id,
    filename: attachment.filename ?? undefined,
    size: attachment.size,
    content_type: attachment.content_type,
    content_disposition: attachment.content_disposition === "inline" ? "inline" : "attachment",
    content_id: attachment.content_id ?? undefined,
    download_url: link.url,
    expires_at: link.expiresAt.toISOString(),
  };
}

/** Replaces cid: references with data URIs (Resend's default `html_format`). Skips images over 2 MiB. */
async function inlineCidImages(env: Env, projectId: string, id: string, html: string, attachments: StoredAttachment[]): Promise<string> {
  let output = html;
  for (const attachment of attachments) {
    if (!attachment.content_id || attachment.size > 2 * 1024 * 1024 || !output.includes(`cid:${attachment.content_id}`)) continue;
    const object = await env.STORAGE.get(receivedKey(projectId, id, `attachments/${attachment.id}`));
    if (!object) continue;
    const bytes = new Uint8Array(await object.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    output = output.split(`cid:${attachment.content_id}`).join(`data:${attachment.content_type};base64,${btoa(binary)}`);
  }
  return output;
}

/**
 * Idempotency-Key support (24 hours, per project). A repeated key with the same body
 * replays the first response; a different body or an in-flight duplicate is a 409.
 */
async function withIdempotency(c: Ctx, handler: () => Promise<unknown>): Promise<Response> {
  const header = c.req.header("idempotency-key");
  if (!header) return c.json(await handler());
  if (header.length > 256) throw new AppError(400, "invalid_idempotency_key", "The key must be between 1-256 chars.");
  const db = c.get("db");
  const projectId = c.get("key").projectId;
  const hash = await sha256Hex(`${c.req.path}\n${c.get("requestBody") ?? ""}`);
  const dayAgo = new Date(Date.now() - 86_400_000);
  const existing = await db.query.idempotencyKeys.findFirst({ where: and(eq(idempotencyKeys.projectId, projectId), eq(idempotencyKeys.key, header)) });
  if (existing && existing.createdAt < dayAgo) await db.delete(idempotencyKeys).where(and(eq(idempotencyKeys.projectId, projectId), eq(idempotencyKeys.key, header)));
  else if (existing) {
    if (existing.requestHash !== hash) throw new AppError(409, "invalid_idempotent_request", "Same idempotency key used with a different request payload. Change your idempotency key or payload.");
    if (!existing.response) throw new AppError(409, "concurrent_idempotent_requests", "Same idempotency key used while original request is still in progress. Try the request again later.");
    return c.json(JSON.parse(existing.response) as object, (existing.statusCode ?? 200) as 200);
  }
  const claimed = await db.insert(idempotencyKeys).values({ projectId, key: header, requestHash: hash }).onConflictDoNothing().returning({ key: idempotencyKeys.key });
  if (!claimed.length) throw new AppError(409, "concurrent_idempotent_requests", "Same idempotency key used while original request is still in progress. Try the request again later.");
  try {
    const result = await handler();
    await db.update(idempotencyKeys).set({ response: JSON.stringify(result), statusCode: 200 }).where(and(eq(idempotencyKeys.projectId, projectId), eq(idempotencyKeys.key, header)));
    return c.json(result as object);
  } catch (error) {
    await db.delete(idempotencyKeys).where(and(eq(idempotencyKeys.projectId, projectId), eq(idempotencyKeys.key, header)));
    throw error;
  }
}
