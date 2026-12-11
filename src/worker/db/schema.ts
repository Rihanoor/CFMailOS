import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Data model
 *
 * Instance level: users, sessions, login tokens, instance settings.
 * Project level (the isolation boundary): every other table carries project_id
 * and every query filters on it.
 */

const ts = (name: string) => integer(name, { mode: "timestamp_ms" });
const createdAt = () => ts("created_at").notNull().default(sql`(unixepoch() * 1000)`);

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name"),
  /** Instance admins manage the Cloudflare connection, instance settings and can create projects. */
  isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
  createdAt: createdAt(),
  lastLoginAt: ts("last_login_at"),
});

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: createdAt(),
  expiresAt: ts("expires_at").notNull(),
  lastSeenAt: ts("last_seen_at"),
  userAgent: text("user_agent"),
  ip: text("ip"),
}, (t) => [index("sessions_user_idx").on(t.userId)]);

export const loginTokens = sqliteTable("login_tokens", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  purpose: text("purpose", { enum: ["login", "invite"] }).notNull(),
  createdAt: createdAt(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
}, (t) => [index("login_tokens_email_idx").on(t.email, t.createdAt)]);

export const instanceSettings = sqliteTable("instance_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Projects and team
// ---------------------------------------------------------------------------

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Days to keep email bodies, received mail, API logs and webhook deliveries. */
  retentionDays: integer("retention_days").notNull().default(30),
  createdAt: createdAt(),
});

export const projectMembers = sqliteTable("project_members", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["owner", "admin", "developer"] }).notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.projectId, t.userId] }), index("project_members_user_idx").on(t.userId)]);

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

export const domains = sqliteTable("domains", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  /** Fully qualified domain used in From addresses, e.g. send.example.com or example.com. */
  name: text("name").notNull().unique(),
  zoneId: text("zone_id"),
  zoneName: text("zone_name"),
  zoneStatus: text("zone_status"),
  nameservers: text("nameservers_json"),
  /** Overall status in Resend vocabulary: not_started | pending | verified | partially_verified | failed. */
  status: text("status").notNull().default("not_started"),

  sendingEnabled: integer("sending_enabled", { mode: "boolean" }).notNull().default(true),
  sendingStatus: text("sending_status").notNull().default("not_started"),
  sendingSubdomainTag: text("sending_subdomain_tag"),
  sendingOrigin: text("sending_origin", { enum: ["created", "adopted"] }),
  /** JSON array of DomainRecord (see shared/types). */
  records: text("records_json").notNull().default("[]"),
  /** JSON array of DNS record ids this app created itself (deleted on removal). */
  createdDnsRecordIds: text("created_dns_record_ids_json").notNull().default("[]"),

  eventsStatus: text("events_status").notNull().default("not_started"),
  eventSubscriptionId: text("event_subscription_id"),
  eventSubscriptionOrigin: text("event_subscription_origin", { enum: ["created", "adopted"] }),

  receivingEnabled: integer("receiving_enabled", { mode: "boolean" }).notNull().default(false),
  receivingStatus: text("receiving_status").notNull().default("disabled"),
  /** For subdomains Cloudflare has no catch-all, so each receiving address gets a literal rule. JSON string[]. */
  receivingAddresses: text("receiving_addresses_json").notNull().default("[]"),
  /** JSON map address -> Cloudflare rule id for literal rules this app created. */
  routingRuleIds: text("routing_rule_ids_json").notNull().default("{}"),
  catchAllManaged: integer("catch_all_managed", { mode: "boolean" }).notNull().default(false),
  routingDnsManaged: integer("routing_dns_managed", { mode: "boolean" }).notNull().default(false),

  openTracking: integer("open_tracking", { mode: "boolean" }).notNull().default(false),
  clickTracking: integer("click_tracking", { mode: "boolean" }).notNull().default(false),

  lastError: text("last_error"),
  lastCheckedAt: ts("last_checked_at"),
  createdAt: createdAt(),
  updatedAt: ts("updated_at"),
}, (t) => [index("domains_project_idx").on(t.projectId)]);

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** SHA-256 of the full token. Tokens carry 256 bits of entropy, so a fast hash is appropriate. */
  tokenHash: text("token_hash").notNull().unique(),
  /** First characters of the token, shown in the dashboard to identify it. */
  tokenPrefix: text("token_prefix").notNull(),
  permission: text("permission", { enum: ["full_access", "sending_access"] }).notNull(),
  domainId: text("domain_id").references(() => domains.id, { onDelete: "cascade" }),
  createdBy: text("created_by"),
  createdAt: createdAt(),
  lastUsedAt: ts("last_used_at"),
}, (t) => [index("api_keys_project_idx").on(t.projectId)]);

// ---------------------------------------------------------------------------
// Outbound email
// ---------------------------------------------------------------------------

export const emails = sqliteTable("emails", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  domainId: text("domain_id"),
  apiKeyId: text("api_key_id"),
  source: text("source", { enum: ["api", "dashboard", "system"] }).notNull().default("api"),
  from: text("from_header").notNull(),
  to: text("to_json").notNull(),
  cc: text("cc_json").notNull().default("[]"),
  bcc: text("bcc_json").notNull().default("[]"),
  replyTo: text("reply_to_json").notNull().default("[]"),
  subject: text("subject").notNull(),
  tags: text("tags_json").notNull().default("[]"),
  /** Resend last_event vocabulary. */
  lastEvent: text("last_event").notNull().default("queued"),
  /** Message-ID returned by Cloudflare, used to correlate delivery events. */
  providerMessageId: text("provider_message_id"),
  hasHtml: integer("has_html", { mode: "boolean" }).notNull().default(false),
  hasText: integer("has_text", { mode: "boolean" }).notNull().default(false),
  attachmentCount: integer("attachment_count").notNull().default(0),
  openTracking: integer("open_tracking", { mode: "boolean" }).notNull().default(false),
  clickTracking: integer("click_tracking", { mode: "boolean" }).notNull().default(false),
  /** False once the retention job has deleted the stored body. */
  contentAvailable: integer("content_available", { mode: "boolean" }).notNull().default(true),
  errorCode: text("error_code"),
  errorMessage: text("error_message"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: createdAt(),
  sentAt: ts("sent_at"),
  updatedAt: ts("updated_at"),
}, (t) => [
  index("emails_project_created_idx").on(t.projectId, t.createdAt),
  index("emails_provider_message_idx").on(t.providerMessageId),
]);

export const emailEvents = sqliteTable("email_events", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  emailId: text("email_id").notNull().references(() => emails.id, { onDelete: "cascade" }),
  /** Resend event name without the "email." prefix: sent, delivered, bounced, opened, ... */
  type: text("type").notNull(),
  recipient: text("recipient"),
  /** Cloudflare event id, used to drop duplicate deliveries from the events queue. */
  providerEventId: text("provider_event_id").unique(),
  data: text("data_json").notNull().default("{}"),
  occurredAt: ts("occurred_at").notNull(),
  createdAt: createdAt(),
}, (t) => [index("email_events_email_idx").on(t.emailId, t.occurredAt)]);

/** Original URLs for click tracking; the tracked link only carries the index. */
export const emailLinks = sqliteTable("email_links", {
  emailId: text("email_id").notNull().references(() => emails.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  url: text("url").notNull(),
}, (t) => [primaryKey({ columns: [t.emailId, t.position] })]);

export const idempotencyKeys = sqliteTable("idempotency_keys", {
  projectId: text("project_id").notNull(),
  key: text("key").notNull(),
  requestHash: text("request_hash").notNull(),
  /** JSON response body replayed for duplicate requests; null while the first request is in flight. */
  response: text("response_json"),
  statusCode: integer("status_code"),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.projectId, t.key] })]);

export const suppressions = sqliteTable("suppressions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  origin: text("origin", { enum: ["bounce", "complaint", "manual"] }).notNull(),
  sourceId: text("source_id"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("suppressions_project_email_idx").on(t.projectId, t.email)]);

// ---------------------------------------------------------------------------
// Inbound email
// ---------------------------------------------------------------------------

export const receivedEmails = sqliteTable("received_emails", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  domainId: text("domain_id"),
  messageId: text("message_id"),
  /** Envelope recipient the message was delivered for. */
  receivedFor: text("received_for").notNull(),
  envelopeFrom: text("envelope_from").notNull(),
  from: text("from_header").notNull(),
  to: text("to_json").notNull().default("[]"),
  cc: text("cc_json").notNull().default("[]"),
  replyTo: text("reply_to_json").notNull().default("[]"),
  subject: text("subject").notNull().default(""),
  snippet: text("snippet").notNull().default(""),
  headers: text("headers_json").notNull().default("{}"),
  /** JSON array of { id, filename, content_type, content_disposition, content_id, size }. */
  attachments: text("attachments_json").notNull().default("[]"),
  size: integer("size").notNull().default(0),
  hasHtml: integer("has_html", { mode: "boolean" }).notNull().default(false),
  hasText: integer("has_text", { mode: "boolean" }).notNull().default(false),
  forwardedTo: text("forwarded_to_json").notNull().default("[]"),
  contentAvailable: integer("content_available", { mode: "boolean" }).notNull().default(true),
  createdAt: createdAt(),
}, (t) => [index("received_project_created_idx").on(t.projectId, t.createdAt)]);

export const forwardingRules = sqliteTable("forwarding_rules", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  domainId: text("domain_id").notNull().references(() => domains.id, { onDelete: "cascade" }),
  /** Local part to match, or "*" for every address on the domain. */
  match: text("match").notNull(),
  destination: text("destination").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: createdAt(),
}, (t) => [index("forwarding_rules_domain_idx").on(t.domainId)]);

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

export const webhooks = sqliteTable("webhooks", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull(),
  events: text("events_json").notNull(),
  /** whsec_... encrypted with APP_SECRET. */
  signingSecret: text("signing_secret").notNull(),
  status: text("status", { enum: ["enabled", "disabled"] }).notNull().default("enabled"),
  createdAt: createdAt(),
}, (t) => [index("webhooks_project_idx").on(t.projectId)]);

export const webhookDeliveries = sqliteTable("webhook_deliveries", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  webhookId: text("webhook_id").notNull().references(() => webhooks.id, { onDelete: "cascade" }),
  eventType: text("event_type").notNull(),
  payload: text("payload_json").notNull(),
  status: text("status", { enum: ["pending", "attempting", "success", "failed"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  responseStatus: integer("response_status"),
  responseBody: text("response_body"),
  error: text("error"),
  createdAt: createdAt(),
  lastAttemptAt: ts("last_attempt_at"),
}, (t) => [index("webhook_deliveries_webhook_idx").on(t.webhookId, t.createdAt), index("webhook_deliveries_project_idx").on(t.projectId, t.createdAt)]);

// ---------------------------------------------------------------------------
// API request logs
// ---------------------------------------------------------------------------

export const apiLogs = sqliteTable("api_logs", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  apiKeyId: text("api_key_id"),
  method: text("method").notNull(),
  path: text("path").notNull(),
  statusCode: integer("status_code").notNull(),
  durationMs: integer("duration_ms").notNull(),
  userAgent: text("user_agent"),
  requestBody: text("request_body"),
  responseBody: text("response_body"),
  createdAt: createdAt(),
}, (t) => [index("api_logs_project_created_idx").on(t.projectId, t.createdAt)]);
