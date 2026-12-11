import { and, eq } from "drizzle-orm";
import PostalMime from "postal-mime";
import type { Db } from "../db/client";
import { domains, forwardingRules, receivedEmails } from "../db/schema";
import { domainOf, formatAddress, localPartOf } from "../lib/address";
import { parseJson } from "./domains";
import { dispatchEvent } from "./webhooks";

export type ReceivedRow = typeof receivedEmails.$inferSelect;

export interface StoredAttachment {
  id: string;
  filename: string | null;
  content_type: string;
  content_disposition: string | null;
  content_id: string | null;
  size: number;
}

export function receivedKey(projectId: string, id: string, part: "raw.eml" | "body.html" | "body.txt" | `attachments/${string}`): string {
  return `received/${projectId}/${id}/${part}`;
}

/** Email Routing handler: store the message, emit email.received, apply forwarding rules. */
export async function handleInbound(message: ForwardableEmailMessage, env: Env, db: Db): Promise<void> {
  const recipient = message.to.toLowerCase();
  const domain = await db.query.domains.findFirst({ where: and(eq(domains.name, domainOf(recipient)), eq(domains.receivingEnabled, true)) });
  if (!domain) {
    message.setReject("Unknown recipient");
    return;
  }
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const parsed = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
  const id = crypto.randomUUID();
  const projectId = domain.projectId;

  const attachments: StoredAttachment[] = [];
  const writes: Promise<unknown>[] = [env.STORAGE.put(receivedKey(projectId, id, "raw.eml"), raw, { httpMetadata: { contentType: "message/rfc822" } })];
  if (parsed.html) writes.push(env.STORAGE.put(receivedKey(projectId, id, "body.html"), parsed.html, { httpMetadata: { contentType: "text/html; charset=utf-8" } }));
  if (parsed.text) writes.push(env.STORAGE.put(receivedKey(projectId, id, "body.txt"), parsed.text, { httpMetadata: { contentType: "text/plain; charset=utf-8" } }));
  for (const item of parsed.attachments) {
    const attachmentId = crypto.randomUUID();
    const content = item.content instanceof ArrayBuffer ? new Uint8Array(item.content) : new TextEncoder().encode(String(item.content));
    attachments.push({
      id: attachmentId,
      filename: item.filename ?? null,
      content_type: item.mimeType || "application/octet-stream",
      content_disposition: item.disposition ?? null,
      content_id: item.contentId?.replace(/^<|>$/g, "") ?? null,
      size: content.byteLength,
    });
    writes.push(env.STORAGE.put(receivedKey(projectId, id, `attachments/${attachmentId}`), content, { httpMetadata: { contentType: item.mimeType || "application/octet-stream" } }));
  }
  await Promise.all(writes);

  const headers: Record<string, string> = {};
  for (const header of parsed.headers) {
    const key = header.key.toLowerCase();
    headers[key] = headers[key] ? `${headers[key]}, ${header.value}` : header.value;
  }
  const list = (items: { address?: string; name?: string }[] | undefined) => (items ?? []).filter((a) => a.address).map((a) => formatAddress({ email: a.address!, name: a.name || undefined }));
  const from = parsed.from?.address ? formatAddress({ email: parsed.from.address, name: parsed.from.name || undefined }) : message.from;
  const snippet = (parsed.text ?? parsed.html?.replace(/<style[\s\S]*?<\/style>|<[^>]+>/gi, " ") ?? "").replace(/\s+/g, " ").trim().slice(0, 200);

  await db.insert(receivedEmails).values({
    id,
    projectId,
    domainId: domain.id,
    messageId: parsed.messageId ?? null,
    receivedFor: recipient,
    envelopeFrom: message.from,
    from,
    to: JSON.stringify(list(parsed.to)),
    cc: JSON.stringify(list(parsed.cc)),
    replyTo: JSON.stringify(list(parsed.replyTo)),
    subject: parsed.subject ?? "",
    snippet,
    headers: JSON.stringify(headers),
    attachments: JSON.stringify(attachments),
    size: raw.byteLength,
    hasHtml: Boolean(parsed.html),
    hasText: Boolean(parsed.text),
  });

  // Forwarding: exact local-part rules first, then the "*" rule.
  const rules = await db.select().from(forwardingRules).where(and(eq(forwardingRules.domainId, domain.id), eq(forwardingRules.enabled, true)));
  const local = localPartOf(recipient);
  const matching = rules.filter((rule) => rule.match === local);
  const targets = (matching.length ? matching : rules.filter((rule) => rule.match === "*")).map((rule) => rule.destination);
  const forwarded: string[] = [];
  for (const destination of [...new Set(targets)]) {
    try {
      await message.forward(destination);
      forwarded.push(destination);
    } catch (error) {
      console.error(JSON.stringify({ message: "forward failed", receivedId: id, destination, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  if (forwarded.length) await db.update(receivedEmails).set({ forwardedTo: JSON.stringify(forwarded) }).where(eq(receivedEmails.id, id));

  const row = (await db.query.receivedEmails.findFirst({ where: eq(receivedEmails.id, id) }))!;
  await dispatchEvent(env, db, projectId, "email.received", receivedEventData(row));
}

export function receivedEventData(row: ReceivedRow) {
  return {
    email_id: row.id,
    created_at: row.createdAt.toISOString(),
    from: row.from,
    to: parseJson<string[]>(row.to, []),
    bcc: [],
    cc: parseJson<string[]>(row.cc, []),
    received_for: [row.receivedFor],
    message_id: row.messageId ?? "",
    subject: row.subject,
    attachments: parseJson<StoredAttachment[]>(row.attachments, []).map(({ size: _size, ...rest }) => rest),
  };
}
