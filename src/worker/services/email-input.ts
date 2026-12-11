import { z } from "zod";
import { formatAddress, parseAddress, type Address } from "../lib/address";
import { base64Encode } from "../lib/crypto";
import { AppError, badRequest } from "../lib/errors";

/**
 * Parses and validates a Resend `POST /emails` body into the shape this app stores
 * and hands to Cloudflare. Limits follow Cloudflare Email Service:
 * 50 recipients, 32 attachments, 25 MiB per message, 998-char subject.
 */

export interface NormalizedAttachment {
  filename: string;
  contentType: string;
  /** Base64. */
  content: string;
  size: number;
  contentId?: string;
  disposition: "attachment" | "inline";
}

export interface NormalizedEmail {
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string;
  html?: string;
  text?: string;
  headers: Record<string, string>;
  attachments: NormalizedAttachment[];
  tags: { name: string; value: string }[];
}

export const MAX_RECIPIENTS = 50;
export const MAX_ATTACHMENTS = 32;
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
const MAX_CUSTOM_HEADERS = 20;
const TAG_RE = /^[A-Za-z0-9_-]{1,256}$/;
/** Headers that must be set through API fields instead (Cloudflare rejects them as custom headers). */
const RESERVED_HEADERS = new Set(["from", "to", "cc", "bcc", "subject", "reply-to", "sender", "date", "message-id", "mime-version", "content-type", "content-transfer-encoding", "return-path", "dkim-signature", "received"]);

const recipientField = z.union([z.string(), z.array(z.string())]);

export const sendEmailSchema = z.object({
  from: z.string({ error: "Missing `from` field." }),
  to: recipientField,
  subject: z.string({ error: "Missing `subject` field." }),
  cc: recipientField.optional().nullable(),
  bcc: recipientField.optional().nullable(),
  reply_to: recipientField.optional().nullable(),
  html: z.string().optional().nullable(),
  text: z.string().optional().nullable(),
  headers: z.record(z.string(), z.union([z.string(), z.number()])).optional().nullable(),
  attachments: z.array(z.object({
    content: z.unknown().optional(),
    filename: z.union([z.string(), z.literal(false)]).optional().nullable(),
    path: z.string().optional().nullable(),
    content_type: z.string().optional().nullable(),
    content_id: z.string().optional().nullable(),
  })).optional().nullable(),
  tags: z.array(z.object({ name: z.string(), value: z.string() })).optional().nullable(),
  scheduled_at: z.string().optional().nullable(),
  template: z.unknown().optional(),
  topic_id: z.string().optional().nullable(),
}, { error: "Request body must be a JSON object." });

export type SendEmailBody = z.infer<typeof sendEmailSchema>;

export interface ParseOptions {
  /** Batch sends do not support attachments or scheduling (same as Resend). */
  batch?: boolean;
  fetcher?: typeof fetch;
}

export async function parseSendEmail(input: unknown, options: ParseOptions = {}): Promise<NormalizedEmail> {
  if (input && typeof input === "object" && !Array.isArray(input) && !("to" in input)) throw new AppError(422, "missing_required_field", "Missing `to` field.");
  const body = sendEmailSchema.parse(input);

  if (body.scheduled_at) throw badRequest("Scheduled sending is not supported by this CFMailOS instance. Send the email when it should go out.", "invalid_parameter");
  if (body.template !== undefined && body.template !== null) throw badRequest("Templates are not supported by this CFMailOS instance. Send `html` or `text` instead.", "invalid_parameter");

  const from = parseAddress(body.from);
  if (!from) throw new AppError(422, "invalid_from_address", "Invalid `from` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.");

  const to = parseRecipients(body.to, "to");
  const cc = parseRecipients(body.cc, "cc");
  const bcc = parseRecipients(body.bcc, "bcc");
  const replyTo = parseRecipients(body.reply_to, "reply_to");
  if (!to.length) throw new AppError(422, "missing_required_field", "Missing `to` field.");
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw badRequest(`Too many recipients. A single email can have at most ${MAX_RECIPIENTS} addresses across to, cc and bcc.`);

  const subject = body.subject.replace(/[\r\n]+/g, " ");
  if (!subject.trim()) throw new AppError(422, "missing_required_field", "Missing `subject` field.");
  if (subject.length > 998) throw badRequest("`subject` must be at most 998 characters.");

  const html = body.html ?? undefined;
  const text = body.text ?? undefined;
  if (!html && !text) throw new AppError(422, "missing_required_field", "Missing `html` or `text` field.");

  const headers: Record<string, string> = {};
  let customCount = 0;
  for (const [rawName, rawValue] of Object.entries(body.headers ?? {})) {
    const name = rawName.trim();
    const value = String(rawValue);
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw badRequest(`Invalid header name \`${rawName}\`.`);
    if (/[\r\n]/.test(value)) throw badRequest(`Header \`${name}\` must not contain line breaks.`);
    if (RESERVED_HEADERS.has(name.toLowerCase())) throw badRequest(`Header \`${name}\` cannot be set directly. Use the matching API field instead.`);
    if (!name.toLowerCase().startsWith("x-")) customCount++;
    headers[name] = value;
  }
  if (customCount > MAX_CUSTOM_HEADERS) throw badRequest(`At most ${MAX_CUSTOM_HEADERS} custom (non X-) headers are allowed.`);

  const tags = (body.tags ?? []).map((tag) => {
    if (!TAG_RE.test(tag.name) || !TAG_RE.test(tag.value)) throw badRequest("Tags should only contain ASCII letters (a–z, A–Z), numbers (0–9), underscores (_), or dashes (-), and be at most 256 characters.");
    return { name: tag.name, value: tag.value };
  });

  const rawAttachments = body.attachments ?? [];
  if (options.batch && rawAttachments.length) throw badRequest("Attachments are not supported in batch sends.", "invalid_parameter");
  if (rawAttachments.length > MAX_ATTACHMENTS) throw badRequest(`At most ${MAX_ATTACHMENTS} attachments are allowed.`);
  const attachments: NormalizedAttachment[] = [];
  for (const [index, item] of rawAttachments.entries()) attachments.push(parseAttachment(item, index));

  const size = (html?.length ?? 0) + (text?.length ?? 0) + attachments.reduce((sum, a) => sum + a.size, 0);
  if (size > MAX_MESSAGE_BYTES) throw new AppError(413, "validation_error", "The email is larger than the 25 MiB limit (including attachments).");

  return { from, to, cc, bcc, replyTo, subject, html, text, headers, attachments, tags };
}

function parseRecipients(value: string | string[] | null | undefined, field: string): Address[] {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter((item) => item.trim() !== "").map((item) => {
    const address = parseAddress(item);
    if (!address) throw badRequest(`Invalid \`${field}\` field. The email address needs to follow the \`email@example.com\` or \`Name <email@example.com>\` format.`);
    return address;
  });
}

function parseAttachment(item: NonNullable<SendEmailBody["attachments"]>[number], index: number): NormalizedAttachment {
  let bytes: Uint8Array | null = null;
  let content: string | null = null;
  let filename = typeof item.filename === "string" ? item.filename : "";
  let contentType = item.content_type ?? "";

  if (item.content !== undefined && item.content !== null) {
    const value = item.content;
    if (typeof value === "string") {
      content = value.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(content)) throw badRequest(`attachments[${index}].content must be base64 encoded.`);
    } else if (Array.isArray(value)) {
      bytes = Uint8Array.from(value as number[]);
    } else if (typeof value === "object" && value && "data" in value && Array.isArray((value as { data: unknown }).data)) {
      // A Node Buffer serialised by JSON.stringify: { type: "Buffer", data: [...] }.
      bytes = Uint8Array.from((value as { data: number[] }).data);
    } else {
      throw badRequest(`attachments[${index}].content must be a base64 string.`);
    }
  } else {
    throw badRequest(`attachments[${index}] needs inline content. Remote attachment URLs are not supported.`);
  }

  if (bytes) content = base64Encode(bytes);
  const encoded = content ?? "";
  const size = bytes?.byteLength ?? Math.floor((encoded.length * 3) / 4) - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
  if (!filename) filename = `attachment-${index + 1}`;
  filename = filename.replace(/[\r\n"]/g, "_").slice(0, 255);
  if (!contentType) contentType = guessContentType(filename);
  const contentId = item.content_id?.replace(/^<|>$/g, "") || undefined;
  return { filename, contentType, content: encoded, size, contentId, disposition: contentId ? "inline" : "attachment" };
}

const MIME: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  txt: "text/plain", csv: "text/csv", html: "text/html", ics: "text/calendar", json: "application/json", xml: "application/xml",
  zip: "application/zip", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function guessContentType(filename: string): string {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  return MIME[extension] ?? "application/octet-stream";
}

export function addressList(addresses: Address[]): string[] {
  return addresses.map(formatAddress);
}
