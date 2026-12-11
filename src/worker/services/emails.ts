import { and, eq, inArray } from "drizzle-orm";
import type { LastEvent } from "../../shared/types";
import type { Db } from "../db/client";
import { domains, emailEvents, emailLinks, emails, suppressions } from "../db/schema";
import { domainOf, formatAddress, type Address } from "../lib/address";
import { base64Decode, newId } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { addOpenPixel, rewriteLinks } from "../lib/tracking";
import { parseJson } from "./domains";
import type { NormalizedEmail } from "./email-input";
import { dispatchEvent } from "./webhooks";

export type EmailRow = typeof emails.$inferSelect;

export interface OutboundJob {
  emailId: string;
}

export interface SendContext {
  projectId: string;
  apiKeyId?: string | null;
  /** When the API key is restricted to one domain. */
  restrictDomainId?: string | null;
  source: "api" | "dashboard" | "system";
}

/** R2 key of the full message (bodies + attachments) used by the queue consumer and the dashboard. */
export function messageKey(projectId: string, emailId: string): string {
  return `emails/${projectId}/${emailId}.json`;
}

/**
 * Validates the sender against the project's verified domains, stores the message,
 * and queues it. Returns the new email id immediately (Resend semantics).
 */
export async function queueEmails(env: Env, db: Db, ctx: SendContext, messages: NormalizedEmail[]): Promise<string[]> {
  const senderDomains = [...new Set(messages.map((m) => domainOf(m.from.email)))];
  const rows = await db.select().from(domains).where(and(eq(domains.projectId, ctx.projectId), inArray(domains.name, senderDomains)));
  const byName = new Map(rows.map((row) => [row.name, row]));
  for (const name of senderDomains) {
    const domain = byName.get(name);
    if (!domain || !domain.sendingEnabled || domain.sendingStatus !== "verified") {
      throw new AppError(403, "validation_error", `The ${name} domain is not verified. Please, add and verify your domain in CFMailOS.`);
    }
    if (ctx.restrictDomainId && domain.id !== ctx.restrictDomainId) {
      throw new AppError(403, "invalid_access", `This API key can only send from its assigned domain, not ${name}.`);
    }
  }

  const allRecipients = [...new Set(messages.flatMap((m) => [...m.to, ...m.cc, ...m.bcc].map((a) => a.email.toLowerCase())))];
  const suppressed = new Set<string>();
  for (let i = 0; i < allRecipients.length; i += 90) {
    const chunk = allRecipients.slice(i, i + 90);
    const found = await db.select({ email: suppressions.email }).from(suppressions).where(and(eq(suppressions.projectId, ctx.projectId), inArray(suppressions.email, chunk)));
    for (const row of found) suppressed.add(row.email);
  }

  const now = new Date();
  const ids: string[] = [];
  const jobs: OutboundJob[] = [];
  const blocked: { id: string; message: NormalizedEmail; recipients: string[] }[] = [];
  const puts: Promise<unknown>[] = [];
  const rowsToInsert: (typeof emails.$inferInsert)[] = [];
  for (const message of messages) {
    const id = crypto.randomUUID();
    ids.push(id);
    const domain = byName.get(domainOf(message.from.email))!;
    const strip = (list: Address[]) => list.filter((a) => !suppressed.has(a.email.toLowerCase()));
    const removed = [...message.to, ...message.cc, ...message.bcc].filter((a) => suppressed.has(a.email.toLowerCase())).map((a) => a.email);
    const deliverable = { ...message, to: strip(message.to), cc: strip(message.cc), bcc: strip(message.bcc) };
    const nothingLeft = deliverable.to.length + deliverable.cc.length + deliverable.bcc.length === 0;

    puts.push(env.STORAGE.put(messageKey(ctx.projectId, id), JSON.stringify(deliverable), { httpMetadata: { contentType: "application/json" } }));
    rowsToInsert.push({
      id,
      projectId: ctx.projectId,
      domainId: domain.id,
      apiKeyId: ctx.apiKeyId ?? null,
      source: ctx.source,
      from: formatAddress(message.from),
      to: JSON.stringify(message.to.map(formatAddress)),
      cc: JSON.stringify(message.cc.map(formatAddress)),
      bcc: JSON.stringify(message.bcc.map(formatAddress)),
      replyTo: JSON.stringify(message.replyTo.map(formatAddress)),
      subject: message.subject,
      tags: JSON.stringify(message.tags),
      lastEvent: nothingLeft ? "suppressed" : "queued",
      hasHtml: Boolean(message.html),
      hasText: Boolean(message.text),
      attachmentCount: message.attachments.length,
      openTracking: domain.openTracking && Boolean(message.html),
      clickTracking: domain.clickTracking && Boolean(message.html),
      createdAt: now,
      updatedAt: now,
    });
    if (removed.length) blocked.push({ id, message, recipients: removed });
    if (!nothingLeft) jobs.push({ emailId: id });
  }

  // Bodies first, then rows (one statement per row keeps D1 under its bound-parameter limit).
  await Promise.all(puts);
  const [first, ...rest] = rowsToInsert.map((row) => db.insert(emails).values(row));
  if (first) await db.batch([first, ...rest]);

  for (let i = 0; i < jobs.length; i += 100) await env.OUTBOUND_QUEUE.sendBatch(jobs.slice(i, i + 100).map((body) => ({ body })));

  for (const item of blocked) {
    await db.insert(emailEvents).values({ id: newId("evt"), projectId: ctx.projectId, emailId: item.id, type: "suppressed", data: JSON.stringify({ recipients: item.recipients }), occurredAt: now });
    const row = (await db.query.emails.findFirst({ where: eq(emails.id, item.id) }))!;
    await dispatchEvent(env, db, ctx.projectId, "email.suppressed", { ...baseEventData(row), suppressed: { message: `Recipient is on the suppression list: ${item.recipients.join(", ")}`, type: "suppression_list" } });
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Queue consumer: hand the message to Cloudflare Email Service
// ---------------------------------------------------------------------------

/** Cloudflare error codes worth retrying; everything else is a permanent failure. */
const RETRYABLE = new Set(["E_RATE_LIMIT_EXCEEDED", "E_INTERNAL_SERVER_ERROR", "E_DAILY_LIMIT_EXCEEDED", "E_EMAIL_SENDING_NOT_READY", "E_DELIVERY_FAILED"]);
export const MAX_SEND_ATTEMPTS = 8;

export type SendOutcome = { done: true } | { done: false; delaySeconds: number };

export async function deliverQueuedEmail(env: Env, db: Db, job: OutboundJob, attempt: number): Promise<SendOutcome> {
  const row = await db.query.emails.findFirst({ where: eq(emails.id, job.emailId) });
  if (!row || row.lastEvent !== "queued") return { done: true };
  const object = await env.STORAGE.get(messageKey(row.projectId, row.id));
  if (!object) {
    await markFailed(env, db, row, "message_missing", "The stored message could not be found.");
    return { done: true };
  }
  const message = await object.json<NormalizedEmail>();
  const html = message.html ? await applyTracking(env, db, row, message.html) : undefined;

  try {
    const result = await env.EMAIL.send(toCloudflareMessage(message, html));
    const now = new Date();
    await db.update(emails).set({ lastEvent: "sent", providerMessageId: normalizeMessageId(result.messageId), sentAt: now, updatedAt: now, attempts: attempt, errorCode: null, errorMessage: null }).where(eq(emails.id, row.id));
    await db.insert(emailEvents).values({ id: newId("evt"), projectId: row.projectId, emailId: row.id, type: "sent", data: "{}", occurredAt: now });
    const sent = (await db.query.emails.findFirst({ where: eq(emails.id, row.id) }))!;
    await dispatchEvent(env, db, row.projectId, "email.sent", baseEventData(sent));
    return { done: true };
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "E_UNKNOWN";
    const reason = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "email send failed", emailId: row.id, code, reason, attempt }));
    if (code === "E_RECIPIENT_SUPPRESSED") {
      await db.update(emails).set({ lastEvent: "suppressed", errorCode: code, errorMessage: reason, attempts: attempt, updatedAt: new Date() }).where(eq(emails.id, row.id));
      await db.insert(emailEvents).values({ id: newId("evt"), projectId: row.projectId, emailId: row.id, type: "suppressed", data: JSON.stringify({ code, reason }), occurredAt: new Date() });
      await dispatchEvent(env, db, row.projectId, "email.suppressed", { ...baseEventData(row), suppressed: { message: reason, type: "cloudflare" } });
      return { done: true };
    }
    if (RETRYABLE.has(code) && attempt < MAX_SEND_ATTEMPTS) {
      await db.update(emails).set({ attempts: attempt, errorCode: code, errorMessage: reason, updatedAt: new Date() }).where(eq(emails.id, row.id));
      return { done: false, delaySeconds: Math.min(30 * 2 ** (attempt - 1), 3600) };
    }
    await markFailed(env, db, row, code, reason);
    return { done: true };
  }
}

export function toCloudflareMessage(message: NormalizedEmail, html: string | undefined): EmailMessageBuilder {
  const address = (a: Address): string | EmailAddress => (a.name ? { email: a.email, name: a.name } : a.email);
  const builder = {
    from: address(message.from),
    to: message.to.map(address),
    subject: message.subject,
    ...(message.cc.length ? { cc: message.cc.map(address) } : {}),
    ...(message.bcc.length ? { bcc: message.bcc.map(address) } : {}),
    // Cloudflare accepts a single Reply-To; Resend allows several, so the first one wins.
    ...(message.replyTo[0] ? { replyTo: address(message.replyTo[0]) } : {}),
    ...(html ? { html } : {}),
    ...(message.text ? { text: message.text } : {}),
    ...(Object.keys(message.headers).length ? { headers: message.headers } : {}),
    ...(message.attachments.length ? {
      attachments: message.attachments.map((a): EmailAttachment => {
        // Storage uses base64; on the Workers binding, use bytes so MIME encoding happens only once.
        const part = { filename: a.filename, type: a.contentType, content: base64Decode(a.content) };
        return a.disposition === "inline" && a.contentId
          ? { ...part, disposition: "inline", contentId: a.contentId }
          : { ...part, disposition: "attachment" };
      }),
    } : {}),
  };
  return builder as EmailMessageBuilder;
}

async function applyTracking(env: Env, db: Db, row: EmailRow, html: string): Promise<string> {
  if (!row.openTracking && !row.clickTracking) return html;
  const base = env.API_URL.replace(/\/$/, "");
  let output = html;
  if (row.clickTracking) {
    const rewritten = await rewriteLinks(output, row.id, base, env.APP_SECRET);
    output = rewritten.html;
    await db.delete(emailLinks).where(eq(emailLinks.emailId, row.id));
    for (let i = 0; i < rewritten.links.length; i += 30) {
      await db.insert(emailLinks).values(rewritten.links.slice(i, i + 30).map((url, offset) => ({ emailId: row.id, position: i + offset, url })));
    }
  }
  if (row.openTracking) output = await addOpenPixel(output, row.id, base, env.APP_SECRET);
  return output;
}

async function markFailed(env: Env, db: Db, row: EmailRow, code: string, reason: string): Promise<void> {
  const now = new Date();
  await db.update(emails).set({ lastEvent: "failed", errorCode: code, errorMessage: reason, updatedAt: now }).where(eq(emails.id, row.id));
  await db.insert(emailEvents).values({ id: newId("evt"), projectId: row.projectId, emailId: row.id, type: "failed", data: JSON.stringify({ code, reason }), occurredAt: now });
  await dispatchEvent(env, db, row.projectId, "email.failed", { ...baseEventData(row), failed: { reason: friendlyFailure(code, reason) } });
}

function friendlyFailure(code: string, reason: string): string {
  const known: Record<string, string> = {
    E_SENDER_NOT_VERIFIED: "The sender address or domain is not verified in Cloudflare Email Service.",
    E_SENDER_DOMAIN_NOT_CONFIGURED: "The sender domain is not onboarded to Cloudflare Email Sending.",
    E_RECIPIENT_PLAN_RESTRICTED: "The Cloudflare plan only allows sending to verified addresses. Workers Paid is required to send to anyone.",
    E_RECIPIENT_NOT_ALLOWED: "Cloudflare does not allow sending to this recipient from this domain.",
    E_CONTENT_TOO_LARGE: "The message is larger than Cloudflare allows (25 MiB).",
    E_ACCOUNT_SUSPENDED: "Email sending is suspended for the Cloudflare account.",
    E_DAILY_LIMIT_EXCEEDED: "The Cloudflare daily sending quota was exceeded.",
  };
  return known[code] ?? reason;
}

export function normalizeMessageId(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.trim().replace(/^<|>$/g, "");
}

// ---------------------------------------------------------------------------
// Events: delivery (Cloudflare), opens and clicks (tracking)
// ---------------------------------------------------------------------------

export interface CloudflareEmailEvent {
  type: string;
  source?: { type?: string; zoneId?: string; domain?: string };
  payload: {
    eventId: string;
    messageId: string;
    recipient?: string;
    sender?: string;
    subject?: string;
    terminal?: boolean;
    delivery?: { status?: string; provider?: string; deliveryTimeMs?: number; smtpStatusCode?: string; smtpEnhancedStatusCode?: string; smtpResponse?: string };
    bounce?: { type?: string; classification?: string; reason?: string };
    complaint?: { type?: string };
    failure?: { reason?: string };
    rejection?: { reason?: string; party?: string; detail?: string };
  };
  metadata?: { eventTimestamp?: string };
}

const EVENT_MAP: Record<string, LastEvent> = {
  delivered: "delivered",
  deferred: "delivery_delayed",
  bounced: "bounced",
  failed: "failed",
  rejected: "failed",
  complained: "complained",
};

/** last_event values that later, softer events must not overwrite. */
const STICKY: LastEvent[] = ["bounced", "complained", "failed", "suppressed"];

export async function processCloudflareEvent(env: Env, db: Db, event: CloudflareEmailEvent): Promise<"processed" | "duplicate" | "ignored" | "unknown_email"> {
  const short = event.type.replace(/^cf\.email\.sending\./, "").replace(/^message\./, "");
  const mapped = EVENT_MAP[short];
  if (!mapped || !event.payload?.messageId) return "ignored";
  const email = await db.query.emails.findFirst({ where: eq(emails.providerMessageId, normalizeMessageId(event.payload.messageId)!) });
  if (!email) return "unknown_email";

  const occurredAt = event.metadata?.eventTimestamp ? new Date(event.metadata.eventTimestamp) : new Date();
  const details = { delivery: event.payload.delivery, bounce: event.payload.bounce, complaint: event.payload.complaint, failure: event.payload.failure, rejection: event.payload.rejection };
  const inserted = await db.insert(emailEvents).values({
    id: newId("evt"), projectId: email.projectId, emailId: email.id, type: mapped, recipient: event.payload.recipient?.toLowerCase() ?? null,
    providerEventId: event.payload.eventId, data: JSON.stringify(details), occurredAt,
  }).onConflictDoNothing().returning({ id: emailEvents.id });
  if (!inserted.length) return "duplicate";

  const current = email.lastEvent as LastEvent;
  const keep = STICKY.includes(current) || (mapped === "delivery_delayed" && ["delivered", "opened", "clicked"].includes(current));
  if (!keep) await db.update(emails).set({ lastEvent: mapped, updatedAt: new Date() }).where(eq(emails.id, email.id));

  const recipient = event.payload.recipient?.toLowerCase();
  if (recipient && (mapped === "complained" || (mapped === "bounced" && event.payload.bounce?.type === "hard"))) {
    await db.insert(suppressions).values({ id: crypto.randomUUID(), projectId: email.projectId, email: recipient, origin: mapped === "complained" ? "complaint" : "bounce", sourceId: email.id }).onConflictDoNothing();
  }

  const data: Record<string, unknown> = baseEventData(email);
  if (mapped === "bounced") data.bounce = { message: event.payload.bounce?.reason ?? event.payload.delivery?.smtpResponse ?? "", subType: event.payload.bounce?.classification ?? "", type: event.payload.bounce?.type === "hard" ? "Permanent" : "Transient" };
  if (mapped === "failed") data.failed = { reason: event.payload.failure?.reason ?? event.payload.rejection?.detail ?? event.payload.rejection?.reason ?? "Delivery failed" };
  await dispatchEvent(env, db, email.projectId, `email.${mapped}` as "email.delivered", data);
  return "processed";
}

export async function recordEngagement(env: Env, db: Db, emailId: string, kind: "opened" | "clicked", details: { link?: string; ipAddress?: string; userAgent?: string }): Promise<void> {
  const email = await db.query.emails.findFirst({ where: eq(emails.id, emailId) });
  if (!email) return;
  const now = new Date();
  await db.insert(emailEvents).values({ id: newId("evt"), projectId: email.projectId, emailId, type: kind, data: JSON.stringify(details), occurredAt: now });
  const current = email.lastEvent as LastEvent;
  if (!STICKY.includes(current) && !(kind === "opened" && current === "clicked")) await db.update(emails).set({ lastEvent: kind, updatedAt: now }).where(eq(emails.id, emailId));
  const data: Record<string, unknown> = baseEventData(email);
  if (kind === "clicked") data.click = { ipAddress: details.ipAddress ?? "", link: details.link ?? "", timestamp: now.toISOString(), userAgent: details.userAgent ?? "" };
  if (kind === "opened") data.open = { ipAddress: details.ipAddress ?? "", timestamp: now.toISOString(), userAgent: details.userAgent ?? "" };
  await dispatchEvent(env, db, email.projectId, `email.${kind}`, data);
}

export function baseEventData(email: EmailRow): Record<string, unknown> {
  const tags = parseJson<{ name: string; value: string }[]>(email.tags, []);
  return {
    created_at: email.createdAt.toISOString(),
    email_id: email.id,
    message_id: email.providerMessageId ? `<${email.providerMessageId}>` : "",
    from: email.from,
    to: parseJson<string[]>(email.to, []),
    subject: email.subject,
    ...(tags.length ? { tags: Object.fromEntries(tags.map((t) => [t.name, t.value])) } : {}),
  };
}
