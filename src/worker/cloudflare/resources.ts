import { CloudflareError, type CloudflareApi } from "./api";

// ---------------------------------------------------------------------------
// Zones
// ---------------------------------------------------------------------------

export interface Zone {
  id: string;
  name: string;
  status: string;
  name_servers?: string[];
  account?: { id: string };
}

/** Candidate zone names for a hostname, longest first: a.b.example.com -> [a.b.example.com, b.example.com, example.com]. */
export function zoneCandidates(hostname: string): string[] {
  const labels = hostname.split(".");
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join("."));
  return out;
}

/** Finds the zone in the connected account that contains `hostname` (most specific match wins). */
export async function findZoneFor(api: CloudflareApi, hostname: string): Promise<Zone | null> {
  for (const candidate of zoneCandidates(hostname)) {
    const zones = await api.get<Zone[]>(`/zones?name=${encodeURIComponent(candidate)}&account.id=${encodeURIComponent(api.accountId)}`);
    const match = zones.find((zone) => zone.name.toLowerCase() === candidate);
    if (match) return match;
  }
  return null;
}

export function listZones(api: CloudflareApi): Promise<Zone[]> {
  return api.list<Zone>(`/zones?account.id=${encodeURIComponent(api.accountId)}`);
}

export function getZone(api: CloudflareApi, zoneId: string): Promise<Zone> {
  return api.get<Zone>(`/zones/${zoneId}`);
}

export function createZone(api: CloudflareApi, name: string): Promise<Zone> {
  return api.post<Zone>("/zones", { account: { id: api.accountId }, name, type: "full" });
}

// ---------------------------------------------------------------------------
// DNS records
// ---------------------------------------------------------------------------

export interface DnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  priority?: number;
  ttl?: number;
  proxied?: boolean;
  meta?: { read_only?: boolean; email_routing?: boolean };
}

export function listDnsRecords(api: CloudflareApi, zoneId: string, filter: { name?: string; type?: string } = {}): Promise<DnsRecord[]> {
  const params = new URLSearchParams();
  if (filter.name) params.set("name", filter.name);
  if (filter.type) params.set("type", filter.type);
  const query = params.size ? `?${params}` : "";
  return api.list<DnsRecord>(`/zones/${zoneId}/dns_records${query}`, 100);
}

export function createDnsRecord(api: CloudflareApi, zoneId: string, record: { type: string; name: string; content: string; priority?: number }): Promise<DnsRecord> {
  return api.post<DnsRecord>(`/zones/${zoneId}/dns_records`, { ...record, ttl: 1, proxied: false, comment: "Managed by CFMailOS" });
}

export async function deleteDnsRecord(api: CloudflareApi, zoneId: string, recordId: string): Promise<void> {
  await ignoreNotFound(api.delete(`/zones/${zoneId}/dns_records/${recordId}`));
}

// ---------------------------------------------------------------------------
// Email Sending (sending domains are called "subdomains" in the API, apex included)
// ---------------------------------------------------------------------------

export interface SendingDomain {
  tag: string;
  name: string;
  enabled: boolean;
  dkim_selector?: string;
  return_path_domain?: string;
  created?: string;
  modified?: string;
}

export interface SendingDnsRecord {
  name?: string;
  type?: string;
  content?: string;
  priority?: number;
  ttl?: number;
}

export async function listSendingDomains(api: CloudflareApi, zoneId: string): Promise<SendingDomain[]> {
  const result = await api.get<SendingDomain[] | null>(`/zones/${zoneId}/email/sending/subdomains`);
  return result ?? [];
}

export function createSendingDomain(api: CloudflareApi, zoneId: string, name: string): Promise<SendingDomain> {
  return api.post<SendingDomain>(`/zones/${zoneId}/email/sending/subdomains`, { name });
}

export async function getSendingDnsRecords(api: CloudflareApi, zoneId: string, tag: string): Promise<SendingDnsRecord[]> {
  const result = await api.get<SendingDnsRecord[] | { records?: SendingDnsRecord[] } | null>(`/zones/${zoneId}/email/sending/subdomains/${tag}/dns`);
  if (Array.isArray(result)) return result;
  return result?.records ?? [];
}

export async function deleteSendingDomain(api: CloudflareApi, zoneId: string, tag: string): Promise<void> {
  await ignoreNotFound(api.delete(`/zones/${zoneId}/email/sending/subdomains/${tag}`));
}

// ---------------------------------------------------------------------------
// Email Routing
// ---------------------------------------------------------------------------

export interface RoutingSettings {
  enabled: boolean;
  name?: string;
  status?: string;
}

export interface RoutingRule {
  id?: string;
  tag?: string;
  name?: string;
  enabled?: boolean;
  matchers?: { type: string; field?: string; value?: string }[];
  actions?: { type: string; value?: string[] }[];
}

export function getRoutingSettings(api: CloudflareApi, zoneId: string): Promise<RoutingSettings> {
  return api.get<RoutingSettings>(`/zones/${zoneId}/email/routing`);
}

/** Adds the Email Routing MX/SPF records for the apex (no name) or a subdomain. */
export function enableRoutingDns(api: CloudflareApi, zoneId: string, name?: string): Promise<RoutingSettings> {
  return api.post<RoutingSettings>(`/zones/${zoneId}/email/routing/dns`, name ? { name } : {});
}

export async function disableRoutingDns(api: CloudflareApi, zoneId: string, name?: string): Promise<void> {
  const path = `/zones/${zoneId}/email/routing/dns`;
  await ignoreNotFound(name ? api.deleteWithBody(path, { name }) : api.delete(path));
}

export function getCatchAll(api: CloudflareApi, zoneId: string): Promise<RoutingRule> {
  return api.get<RoutingRule>(`/zones/${zoneId}/email/routing/rules/catch_all`);
}

export function setCatchAll(api: CloudflareApi, zoneId: string, rule: RoutingRule): Promise<RoutingRule> {
  return api.put<RoutingRule>(`/zones/${zoneId}/email/routing/rules/catch_all`, rule);
}

export function listRoutingRules(api: CloudflareApi, zoneId: string): Promise<RoutingRule[]> {
  return api.list<RoutingRule>(`/zones/${zoneId}/email/routing/rules`);
}

export function createRoutingRule(api: CloudflareApi, zoneId: string, rule: RoutingRule): Promise<RoutingRule> {
  return api.post<RoutingRule>(`/zones/${zoneId}/email/routing/rules`, rule);
}

export async function deleteRoutingRule(api: CloudflareApi, zoneId: string, ruleId: string): Promise<void> {
  await ignoreNotFound(api.delete(`/zones/${zoneId}/email/routing/rules/${ruleId}`));
}

export function workerRule(name: string, workerName: string, address?: string): RoutingRule {
  return {
    name,
    enabled: true,
    matchers: address ? [{ type: "literal", field: "to", value: address }] : [{ type: "all" }],
    actions: [{ type: "worker", value: [workerName] }],
  };
}

export function ruleTargetsWorker(rule: RoutingRule, workerName: string): boolean {
  return Boolean(rule.actions?.some((action) => action.type === "worker" && action.value?.includes(workerName)));
}

export interface DestinationAddress {
  id?: string;
  tag?: string;
  email: string;
  verified?: string | null;
}

export function listDestinationAddresses(api: CloudflareApi): Promise<DestinationAddress[]> {
  return api.list<DestinationAddress>(api.account("/email/routing/addresses"));
}

export function createDestinationAddress(api: CloudflareApi, email: string): Promise<DestinationAddress> {
  return api.post<DestinationAddress>(api.account("/email/routing/addresses"), { email });
}

// ---------------------------------------------------------------------------
// Queues + event subscriptions (delivery events for a sending domain)
// ---------------------------------------------------------------------------

export const SENDING_EVENTS = ["message.delivered", "message.deferred", "message.bounced", "message.failed", "message.rejected", "message.complained"] as const;

export interface QueueInfo {
  queue_id: string;
  queue_name: string;
}

export interface EventSubscription {
  id: string;
  name: string;
  enabled: boolean;
  events: string[];
  source: { type: string; domain?: string; zone_id?: string; zoneId?: string };
  destination: { type: string; queue_id?: string };
}

export async function findQueue(api: CloudflareApi, name: string): Promise<QueueInfo | null> {
  const queues = await api.list<QueueInfo>(api.account("/queues"));
  return queues.find((queue) => queue.queue_name === name) ?? null;
}

export function listEventSubscriptions(api: CloudflareApi): Promise<EventSubscription[]> {
  return api.list<EventSubscription>(api.account("/event_subscriptions/subscriptions"));
}

export function createEventSubscription(api: CloudflareApi, input: { name: string; zoneId: string; domain: string; queueId: string }): Promise<EventSubscription> {
  return api.post<EventSubscription>(api.account("/event_subscriptions/subscriptions"), {
    name: input.name,
    enabled: true,
    source: { type: "email.sending", zone_id: input.zoneId, domain: input.domain },
    destination: { type: "queues.queue", queue_id: input.queueId },
    events: SENDING_EVENTS,
  });
}

export function updateEventSubscription(api: CloudflareApi, id: string, input: { enabled: boolean; events: readonly string[] }): Promise<EventSubscription> {
  return api.patch<EventSubscription>(api.account(`/event_subscriptions/subscriptions/${id}`), input);
}

export async function deleteEventSubscription(api: CloudflareApi, id: string): Promise<void> {
  await ignoreNotFound(api.delete(api.account(`/event_subscriptions/subscriptions/${id}`)));
}

// ---------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------

export async function verifyToken(api: CloudflareApi): Promise<{ status: string }> {
  try {
    return await api.get<{ status: string }>(api.account("/tokens/verify"));
  } catch (error) {
    // User-owned tokens verify on /user/tokens/verify; account-owned tokens on /accounts/:id/tokens/verify.
    if (error instanceof CloudflareError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      return api.get<{ status: string }>("/user/tokens/verify");
    }
    throw error;
  }
}

async function ignoreNotFound(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CloudflareError && error.status === 404) return;
    throw error;
  }
}
