import { and, eq } from "drizzle-orm";
import { appApi } from "./api/app";
import { resendApi } from "./api/resend";
import { getDb } from "./db/client";
import { emailLinks } from "./db/schema";
import { verifySignedValue } from "./lib/crypto";
import { TRANSPARENT_GIF } from "./lib/tracking";
import { deliverQueuedEmail, processCloudflareEvent, recordEngagement, type CloudflareEmailEvent, type OutboundJob } from "./services/emails";
import { serveSignedDownload } from "./services/files";
import { handleInbound } from "./services/inbound";
import { runRetention } from "./services/retention";
import { deliverWebhook, type WebhookJob } from "./services/webhooks";

/**
 * Request routing
 *
 *   /app-api/*          dashboard API (session cookie)
 *   /t/o/*, /t/c/*      open and click tracking
 *   /files              signed downloads (received attachments, raw messages)
 *   /health             health check
 *   everything else     Resend-compatible API when the request targets the API
 *                       host, carries an Authorization header, or is not a GET;
 *                       otherwise the dashboard (static assets, SPA fallback).
 */
async function handleFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path.startsWith("/app-api/") || path === "/app-api") return appApi.fetch(request, env, ctx);
  if (path === "/health") return Response.json({ status: "ok", service: "cfmailos", time: new Date().toISOString() });
  if (path.startsWith("/t/o/") || path.startsWith("/t/c/")) return handleTracking(request, env, ctx, url);
  if (path === "/files") return serveSignedDownload(env, request);

  const apiHost = hostOf(env.API_URL);
  const appHost = hostOf(env.APP_URL);
  const isApiHost = apiHost !== null && apiHost !== appHost && url.host === apiHost;
  const isApiRequest = isApiHost || request.headers.has("authorization") || (request.method !== "GET" && request.method !== "HEAD");
  if (isApiRequest) return resendApi.fetch(request, env, ctx);

  const response = await env.ASSETS.fetch(request);
  return withSecurityHeaders(response);
}

async function handleTracking(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean); // ["t", "o"|"c", emailId, ...]
  const details = { ipAddress: request.headers.get("cf-connecting-ip") ?? "", userAgent: request.headers.get("user-agent") ?? "" };
  const db = getDb(env);
  if (parts[1] === "o") {
    const [, , emailId, signature] = parts;
    if (emailId && signature && (await verifySignedValue(env.APP_SECRET, "open", emailId, signature))) {
      ctx.waitUntil(recordEngagement(env, db, emailId, "opened", details).catch((error) => console.error("open tracking failed", error)));
    }
    return new Response(TRANSPARENT_GIF, { headers: { "content-type": "image/gif", "cache-control": "no-store, max-age=0" } });
  }
  const [, , emailId, position, signature] = parts;
  if (!emailId || !position || !signature || !(await verifySignedValue(env.APP_SECRET, "click", `${emailId}:${position}`, signature))) {
    return new Response("This link is invalid.", { status: 404 });
  }
  const link = await db.query.emailLinks.findFirst({ where: and(eq(emailLinks.emailId, emailId), eq(emailLinks.position, Number(position))) });
  if (!link) return new Response("This link has expired.", { status: 410 });
  ctx.waitUntil(recordEngagement(env, db, emailId, "clicked", { ...details, link: link.url }).catch((error) => console.error("click tracking failed", error)));
  return new Response(null, { status: 302, headers: { location: link.url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

function hostOf(value: string | undefined): string | null {
  try {
    return value ? new URL(value).host : null;
  } catch {
    return null;
  }
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "same-origin");
  if ((headers.get("content-type") ?? "").includes("text/html")) {
    headers.set("x-frame-options", "DENY");
    headers.set("content-security-policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function handleQueue(batch: MessageBatch, env: Env): Promise<void> {
  const db = getDb(env);
  for (const message of batch.messages) {
    try {
      if (batch.queue === env.EVENTS_QUEUE_NAME) {
        const result = await processCloudflareEvent(env, db, message.body as CloudflareEmailEvent);
        // The send call may still be recording the provider message id; try again shortly.
        if (result === "unknown_email" && message.attempts < 5) message.retry({ delaySeconds: 15 * message.attempts });
        else message.ack();
      } else if (batch.queue.endsWith("-outbound")) {
        const outcome = await deliverQueuedEmail(env, db, message.body as OutboundJob, message.attempts);
        if (outcome.done) message.ack();
        else message.retry({ delaySeconds: outcome.delaySeconds });
      } else if (batch.queue.endsWith("-webhooks")) {
        const outcome = await deliverWebhook(env, db, message.body as WebhookJob);
        if (outcome.done) message.ack();
        else message.retry({ delaySeconds: outcome.delaySeconds });
      } else {
        console.warn(JSON.stringify({ message: "message from unknown queue", queue: batch.queue }));
        message.ack();
      }
    } catch (error) {
      console.error(JSON.stringify({ message: "queue message failed", queue: batch.queue, id: message.id, attempts: message.attempts, error: error instanceof Error ? error.message : String(error) }));
      message.retry({ delaySeconds: Math.min(30 * message.attempts, 600) });
    }
  }
}

export default {
  fetch: handleFetch,
  async email(message, env) {
    await handleInbound(message, env, getDb(env));
  },
  queue: handleQueue,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runRetention(env, getDb(env)));
  },
} satisfies ExportedHandler<Env>;
