import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { apiKeys, domains } from "../db/schema";
import { randomToken, sha256Hex } from "../lib/crypto";
import { AppError, badRequest } from "../lib/errors";

export type ApiKeyRow = typeof apiKeys.$inferSelect;

/**
 * Keys look like Resend's (`re_...`) so tools that check the prefix keep working.
 * Only a SHA-256 of the token is stored; the token is shown once.
 */
export async function createApiKey(db: Db, projectId: string, input: { name: string; permission?: "full_access" | "sending_access"; domainId?: string | null }, createdBy: string | null): Promise<{ id: string; token: string }> {
  const name = input.name.trim();
  if (!name || name.length > 50) throw badRequest("`name` must be between 1 and 50 characters.");
  const permission = input.permission ?? "full_access";
  if (input.domainId) {
    if (permission !== "sending_access") throw badRequest("`domain_id` can only be used with `sending_access` permission.", "invalid_parameter");
    const domain = await db.query.domains.findFirst({ where: and(eq(domains.id, input.domainId), eq(domains.projectId, projectId)) });
    if (!domain) throw badRequest("`domain_id` does not belong to this project.", "invalid_parameter");
  }
  const id = crypto.randomUUID();
  const token = `re_${randomToken(32)}`;
  await db.insert(apiKeys).values({ id, projectId, name, tokenHash: await sha256Hex(token), tokenPrefix: token.slice(0, 9), permission, domainId: input.domainId ?? null, createdBy });
  return { id, token };
}

export async function authenticateApiKey(db: Db, authorization: string | undefined): Promise<ApiKeyRow> {
  if (!authorization) throw new AppError(401, "missing_api_key", "Missing API key in the authorization header. Include the following header in the request: Authorization: Bearer YOUR_API_KEY");
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!match?.[1]) throw new AppError(401, "missing_api_key", "Missing API key in the authorization header. Include the following header in the request: Authorization: Bearer YOUR_API_KEY");
  const key = await db.query.apiKeys.findFirst({ where: eq(apiKeys.tokenHash, await sha256Hex(match[1])) });
  if (!key) throw new AppError(403, "invalid_api_key", "API key is invalid");
  return key;
}

export async function touchApiKey(db: Db, key: ApiKeyRow): Promise<void> {
  // Write at most once a minute per key.
  if (key.lastUsedAt && Date.now() - key.lastUsedAt.getTime() < 60_000) return;
  await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id));
}
