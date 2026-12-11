import { and, eq, inArray, isNotNull, lt, or } from "drizzle-orm";
import type { Db } from "../db/client";
import { apiLogs, emails, idempotencyKeys, loginTokens, projects, receivedEmails, sessions, webhookDeliveries } from "../db/schema";
import { messageKey } from "./emails";
import { parseJson } from "./domains";
import { receivedKey, type StoredAttachment } from "./inbound";

/** Rows processed per table per run; the cron runs daily, so backlogs drain over a few days. */
const LIMIT = 2000;

/**
 * Daily cleanup. Each project's retention window applies to sent emails, received
 * emails, API logs and webhook deliveries (rows and stored bodies are deleted).
 */
export async function runRetention(env: Env, db: Db): Promise<void> {
  const now = Date.now();
  for (const project of await db.select().from(projects)) {
    const cutoff = new Date(now - project.retentionDays * 86_400_000);
    try {
      await purgeEmails(env, db, project.id, cutoff);
      await purgeReceived(env, db, project.id, cutoff);
      await db.delete(apiLogs).where(and(eq(apiLogs.projectId, project.id), lt(apiLogs.createdAt, cutoff)));
      await db.delete(webhookDeliveries).where(and(eq(webhookDeliveries.projectId, project.id), lt(webhookDeliveries.createdAt, cutoff)));
    } catch (error) {
      console.error(JSON.stringify({ message: "retention failed", projectId: project.id, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  const dayAgo = new Date(now - 86_400_000);
  await db.delete(idempotencyKeys).where(lt(idempotencyKeys.createdAt, dayAgo));
  await db.delete(loginTokens).where(or(lt(loginTokens.expiresAt, new Date(now)), and(isNotNull(loginTokens.usedAt), lt(loginTokens.createdAt, dayAgo))));
  await db.delete(sessions).where(lt(sessions.expiresAt, new Date(now)));
}

async function purgeEmails(env: Env, db: Db, projectId: string, cutoff: Date): Promise<void> {
  const rows = await db.select({ id: emails.id }).from(emails).where(and(eq(emails.projectId, projectId), lt(emails.createdAt, cutoff))).limit(LIMIT);
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    await env.STORAGE.delete(chunk.map((row) => messageKey(projectId, row.id)));
    await db.delete(emails).where(inArray(emails.id, chunk.map((row) => row.id)));
  }
}

async function purgeReceived(env: Env, db: Db, projectId: string, cutoff: Date): Promise<void> {
  const rows = await db.select({ id: receivedEmails.id, attachments: receivedEmails.attachments }).from(receivedEmails).where(and(eq(receivedEmails.projectId, projectId), lt(receivedEmails.createdAt, cutoff))).limit(LIMIT);
  for (let i = 0; i < rows.length; i += 50) {
    const chunk = rows.slice(i, i + 50);
    const keys = chunk.flatMap((row) => [
      receivedKey(projectId, row.id, "raw.eml"),
      receivedKey(projectId, row.id, "body.html"),
      receivedKey(projectId, row.id, "body.txt"),
      ...parseJson<StoredAttachment[]>(row.attachments, []).map((a) => receivedKey(projectId, row.id, `attachments/${a.id}`)),
    ]);
    for (let k = 0; k < keys.length; k += 1000) await env.STORAGE.delete(keys.slice(k, k + 1000));
    await db.delete(receivedEmails).where(inArray(receivedEmails.id, chunk.map((row) => row.id)));
  }
}
