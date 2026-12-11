import type { DomainRecord } from "../../shared/types";
import type { domains, emails, receivedEmails, suppressions, webhooks } from "../db/schema";
import { parseJson } from "../services/domains";
import type { StoredAttachment } from "../services/inbound";

/** Converters from database rows to Resend API response shapes. */

type EmailRow = typeof emails.$inferSelect;
type DomainRow = typeof domains.$inferSelect;
type WebhookRow = typeof webhooks.$inferSelect;
type ReceivedRow = typeof receivedEmails.$inferSelect;
type SuppressionRow = typeof suppressions.$inferSelect;

const list = (value: string): string[] => parseJson<string[]>(value, []);
const nullableList = (value: string): string[] | null => {
  const items = list(value);
  return items.length ? items : null;
};

export function emailListItem(row: EmailRow) {
  return {
    id: row.id,
    to: list(row.to),
    from: row.from,
    created_at: row.createdAt.toISOString(),
    subject: row.subject,
    bcc: nullableList(row.bcc),
    cc: nullableList(row.cc),
    reply_to: nullableList(row.replyTo),
    last_event: row.lastEvent,
    scheduled_at: null,
    message_id: row.providerMessageId ? `<${row.providerMessageId}>` : null,
  };
}

export function emailDetail(row: EmailRow, body: { html?: string | null; text?: string | null }) {
  return {
    object: "email" as const,
    ...emailListItem(row),
    html: body.html ?? null,
    text: body.text ?? null,
    tags: parseJson<{ name: string; value: string }[]>(row.tags, []),
  };
}

export function domainCapabilities(row: DomainRow) {
  return { sending: row.sendingEnabled ? "enabled" : "disabled", receiving: row.receivingEnabled ? "enabled" : "disabled" } as const;
}

export function domainSummary(row: DomainRow) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    created_at: row.createdAt.toISOString(),
    region: "cloudflare",
    capabilities: domainCapabilities(row),
    open_tracking: row.openTracking,
    click_tracking: row.clickTracking,
  };
}

export function domainDetail(row: DomainRow) {
  return { object: "domain" as const, ...domainSummary(row), records: parseJson<DomainRecord[]>(row.records, []) };
}

export function webhookSummary(row: WebhookRow) {
  return { id: row.id, endpoint: row.endpoint, created_at: row.createdAt.toISOString(), status: row.status, events: parseJson<string[]>(row.events, []) };
}

export function receivedListItem(row: ReceivedRow) {
  return {
    id: row.id,
    to: list(row.to),
    from: row.from,
    created_at: row.createdAt.toISOString(),
    subject: row.subject,
    bcc: null,
    cc: nullableList(row.cc),
    reply_to: nullableList(row.replyTo),
    received_for: [row.receivedFor],
    message_id: row.messageId ?? "",
    attachments: parseJson<StoredAttachment[]>(row.attachments, []),
  };
}

export function suppressionItem(row: SuppressionRow) {
  return { id: row.id, email: row.email, origin: row.origin, source_id: row.sourceId, created_at: row.createdAt.toISOString() };
}
