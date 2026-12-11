/** Types and constants shared by the Worker and the dashboard. */

export const ROLES = ["owner", "admin", "developer"] as const;
export type Role = (typeof ROLES)[number];

export const EMAIL_EVENTS = [
  "email.sent",
  "email.delivered",
  "email.delivery_delayed",
  "email.bounced",
  "email.complained",
  "email.opened",
  "email.clicked",
  "email.failed",
  "email.suppressed",
  "email.received",
] as const;
export const DOMAIN_EVENTS = ["domain.created", "domain.updated", "domain.deleted"] as const;
export const WEBHOOK_EVENTS = [...EMAIL_EVENTS, ...DOMAIN_EVENTS] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

export type LastEvent =
  | "queued" | "sent" | "delivered" | "delivery_delayed" | "bounced" | "complained"
  | "opened" | "clicked" | "failed" | "suppressed" | "canceled" | "scheduled";

export type RecordStatus = "not_started" | "pending" | "verified" | "failed" | "temporary_failure";
export type DomainStatus = "not_started" | "pending" | "verified" | "partially_verified" | "failed";

/** A DNS record in Resend's response shape. */
export interface DomainRecord {
  record: "SPF" | "DKIM" | "DMARC" | "Receiving" | "Return-Path";
  name: string;
  type: "MX" | "TXT" | "CNAME";
  value: string;
  ttl: string;
  status: RecordStatus;
  priority?: number;
}

export type ComponentStatus = "disabled" | "not_started" | "pending" | "verified" | "failed";

/** Roles allowed to perform each kind of dashboard action. */
export const PERMISSIONS = {
  manageProject: ["owner"],
  manageMembers: ["owner", "admin"],
  manageDomains: ["owner", "admin"],
  manageApiKeys: ["owner", "admin", "developer"],
  manageWebhooks: ["owner", "admin", "developer"],
  manageSuppressions: ["owner", "admin", "developer"],
  sendTest: ["owner", "admin", "developer"],
  read: ["owner", "admin", "developer"],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role | null | undefined, permission: Permission): boolean {
  return Boolean(role && (PERMISSIONS[permission] as readonly Role[]).includes(role));
}
