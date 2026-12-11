import { and, eq } from "drizzle-orm";
import type { WebhookEventType } from "../../shared/types";
import type { Db } from "../db/client";
import { webhookDeliveries, webhooks } from "../db/schema";
import { base64Decode, base64Encode, decryptString, encryptString, hmacSha256, newId, randomBytes } from "../lib/crypto";
import { badRequest } from "../lib/errors";

export interface WebhookJob {
  deliveryId: string;
}

/** Seconds to wait before each retry. Ten attempts span roughly a day, like Resend/Svix. */
export const RETRY_SCHEDULE = [5, 30, 120, 600, 1800, 3600, 7200, 14400, 28800, 43200];
const TIMEOUT_MS = 15_000;

export function generateSigningSecret(): string {
  return `whsec_${base64Encode(randomBytes(24))}`;
}

export function encryptSecret(env: Env, secret: string): Promise<string> {
  return encryptString(env.APP_SECRET, secret);
}

export function decryptSecret(env: Env, stored: string): Promise<string> {
  return decryptString(env.APP_SECRET, stored);
}

/**
 * Svix / Standard Webhooks signature. The Resend SDK's `webhooks.verify()` and the
 * `svix` package both accept it: base64(HMAC-SHA256(secretBytes, `${id}.${timestamp}.${body}`)).
 */
export async function signPayload(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = base64Decode(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  return `v1,${base64Encode(await hmacSha256(key, `${id}.${timestamp}.${body}`))}`;
}

export function validateWebhookEndpoint(env: { DEV_MODE?: string; WEBHOOK_ALLOWED_HOSTS?: string }, endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw badRequest("The webhook endpoint must be a valid URL.", "invalid_parameter");
  }
  const localDev = env.DEV_MODE === "true" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !localDev) throw badRequest("The webhook endpoint must use https://.", "invalid_parameter");
  if (url.username || url.password) throw badRequest("The webhook endpoint must not contain credentials.", "invalid_parameter");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const privateHost = host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")
    || /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host === "::1" || /^f[cd]/i.test(host);
  if (privateHost && !localDev) throw badRequest("The webhook endpoint must be a public address.", "invalid_parameter");
  const allowed = (env.WEBHOOK_ALLOWED_HOSTS ?? "").split(",").map((entry) => entry.trim().toLowerCase());
  if (!localDev && (!allowed.includes(url.hostname) || url.port || !host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":"))) {
    throw badRequest("Add the public HTTPS hostname to the instance webhook allowlist first.", "invalid_parameter");
  }
  return url.toString();
}

/** Records a delivery for every enabled webhook subscribed to `type` and queues it. */
export async function dispatchEvent(env: Env, db: Db, projectId: string, type: WebhookEventType, data: Record<string, unknown>): Promise<void> {
  const hooks = await db.select().from(webhooks).where(and(eq(webhooks.projectId, projectId), eq(webhooks.status, "enabled")));
  const targets = hooks.filter((hook) => (JSON.parse(hook.events) as string[]).includes(type));
  if (!targets.length) return;
  const createdAt = new Date();
  const payload = JSON.stringify({ type, created_at: createdAt.toISOString(), data });
  const rows = targets.map((hook) => ({ id: newId("msg"), projectId, webhookId: hook.id, eventType: type, payload, createdAt }));
  await db.insert(webhookDeliveries).values(rows);
  await env.WEBHOOK_QUEUE.sendBatch(rows.map((row) => ({ body: { deliveryId: row.id } satisfies WebhookJob })));
}

/** Sends one test event to a single webhook regardless of its subscriptions. */
export async function sendTestEvent(env: Env, db: Db, projectId: string, webhookId: string): Promise<string> {
  const createdAt = new Date();
  const payload = JSON.stringify({
    type: "email.delivered",
    created_at: createdAt.toISOString(),
    data: { email_id: "00000000-0000-4000-8000-000000000000", created_at: createdAt.toISOString(), from: "CFMailOS <test@example.com>", to: ["delivered@example.com"], subject: "Test webhook event", message_id: "<test@example.com>", test: true },
  });
  const id = newId("msg");
  await db.insert(webhookDeliveries).values({ id, projectId, webhookId, eventType: "email.delivered", payload, createdAt });
  await env.WEBHOOK_QUEUE.send({ deliveryId: id } satisfies WebhookJob);
  return id;
}

export type DeliveryOutcome = { done: true } | { done: false; delaySeconds: number };

export async function deliverWebhook(env: Env, db: Db, job: WebhookJob, fetcher: typeof fetch = fetch): Promise<DeliveryOutcome> {
  const delivery = await db.query.webhookDeliveries.findFirst({ where: eq(webhookDeliveries.id, job.deliveryId) });
  if (!delivery || delivery.status === "success") return { done: true };
  const hook = await db.query.webhooks.findFirst({ where: eq(webhooks.id, delivery.webhookId) });
  if (!hook) return { done: true };

  const attempts = delivery.attempts + 1;
  await db.update(webhookDeliveries).set({ status: "attempting", attempts, lastAttemptAt: new Date() }).where(eq(webhookDeliveries.id, delivery.id));

  let responseStatus: number | null = null;
  let responseBody: string | null = null;
  let error: string | null = null;
  try {
    const secret = await decryptSecret(env, hook.signingSecret);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signPayload(secret, delivery.id, timestamp, delivery.payload);
    const endpoint = validateWebhookEndpoint(env, hook.endpoint);
    const response = await fetcher(endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "user-agent": "CFMailOS-Webhooks/2.0",
        "svix-id": delivery.id,
        "svix-timestamp": String(timestamp),
        "svix-signature": signature,
        "webhook-id": delivery.id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signature,
      },
      body: delivery.payload,
    });
    responseStatus = response.status;
    responseBody = (await response.text().catch(() => "")).slice(0, 2000);
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }

  const ok = responseStatus !== null && responseStatus >= 200 && responseStatus < 300;
  const exhausted = attempts >= RETRY_SCHEDULE.length;
  await db.update(webhookDeliveries).set({
    status: ok ? "success" : exhausted ? "failed" : "pending",
    responseStatus,
    responseBody,
    error: ok ? null : error ?? `Endpoint responded with HTTP ${responseStatus}`,
  }).where(eq(webhookDeliveries.id, delivery.id));
  if (ok || exhausted) return { done: true };
  return { done: false, delaySeconds: RETRY_SCHEDULE[attempts - 1] ?? 3600 };
}

export async function retryDelivery(env: Env, db: Db, projectId: string, deliveryId: string): Promise<void> {
  const delivery = await db.query.webhookDeliveries.findFirst({ where: and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.projectId, projectId)) });
  if (!delivery) throw badRequest("Delivery not found");
  await db.update(webhookDeliveries).set({ status: "pending", attempts: 0, error: null }).where(eq(webhookDeliveries.id, delivery.id));
  await env.WEBHOOK_QUEUE.send({ deliveryId: delivery.id } satisfies WebhookJob);
}
