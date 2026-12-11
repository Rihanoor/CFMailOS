import { and, eq } from "drizzle-orm";
import type { ComponentStatus, DomainRecord, DomainStatus, RecordStatus } from "../../shared/types";
import { CloudflareError, cloudflareFromEnv, type CloudflareApi } from "../cloudflare/api";
import * as cf from "../cloudflare/resources";
import type { Db } from "../db/client";
import { domains } from "../db/schema";
import { isEmail, normalizeDomainName } from "../lib/address";
import { AppError, badRequest, conflict, notFound } from "../lib/errors";
import { dispatchEvent } from "./webhooks";

export type DomainRow = typeof domains.$inferSelect;

export interface AddDomainInput {
  name: string;
  sending?: boolean;
  receiving?: boolean;
  receivingAddresses?: string[];
  openTracking?: boolean;
  clickTracking?: boolean;
  /** Add the domain's zone to Cloudflare when no zone exists yet (dashboard only). */
  createZone?: string;
  /** Operator confirmed replacing existing MX records / an existing catch-all rule. */
  confirm?: boolean;
}

export interface SyncOptions {
  /** Create or fix missing Cloudflare resources. False only inspects. */
  repair?: boolean;
  confirm?: boolean;
  fetcher?: typeof fetch;
}

const CLOUDFLARE_MX = /(^|\.)mx\.cloudflare\.net$/i;
const SUBSCRIPTION_PREFIX = "cfmailos-app-";

// ---------------------------------------------------------------------------
// Public operations
// ---------------------------------------------------------------------------

export async function addDomain(env: Env, db: Db, projectId: string, input: AddDomainInput, options: SyncOptions = {}): Promise<DomainRow> {
  const name = normalizeDomainName(input.name);
  if (!name) throw badRequest("Enter a valid domain such as example.com or send.example.com.", "invalid_parameter");
  const sending = input.sending ?? true;
  const receiving = input.receiving ?? false;
  if (!sending && !receiving) throw badRequest("Enable sending, receiving, or both.");

  const existing = await db.query.domains.findFirst({ where: eq(domains.name, name) });
  if (existing) {
    if (existing.projectId === projectId) throw conflict(`${name} has already been added to this project.`, "validation_error");
    throw conflict(`${name} is already used by another project on this instance.`, "validation_error");
  }

  const api = cloudflareFromEnv(env, options.fetcher);
  let zone = await cf.findZoneFor(api, name);
  if (!zone) {
    const zoneName = input.createZone ? normalizeDomainName(input.createZone) : null;
    if (!zoneName) {
      throw new AppError(422, "zone_not_found", `No Cloudflare zone in the connected account contains ${name}. Add the domain to Cloudflare first, or let CFMailOS add it for you.`, { suggestedZone: suggestZone(name) });
    }
    if (name !== zoneName && !name.endsWith(`.${zoneName}`)) throw badRequest(`${name} is not inside ${zoneName}.`);
    zone = await cf.createZone(api, zoneName);
  }

  const addresses = normalizeAddresses(input.receivingAddresses ?? [], name);
  const isApex = name === zone.name.toLowerCase();
  if (receiving && !isApex && addresses.length === 0) {
    throw badRequest("Cloudflare only supports catch-all routing on the root domain. List the addresses to receive on this subdomain (for example support@" + name + ").");
  }
  if (receiving && zone.status === "active" && !input.confirm) await assertNoMxConflict(api, zone.id, name);

  const id = crypto.randomUUID();
  const now = new Date();
  await db.insert(domains).values({
    id,
    projectId,
    name,
    zoneId: zone.id,
    zoneName: zone.name.toLowerCase(),
    zoneStatus: zone.status,
    nameservers: JSON.stringify(zone.name_servers ?? []),
    status: "pending",
    sendingEnabled: sending,
    sendingStatus: sending ? "not_started" : "disabled",
    receivingEnabled: receiving,
    receivingStatus: receiving ? "not_started" : "disabled",
    receivingAddresses: JSON.stringify(addresses),
    openTracking: input.openTracking ?? false,
    clickTracking: input.clickTracking ?? false,
    createdAt: now,
    updatedAt: now,
  });

  const row = await syncDomain(env, db, id, { ...options, repair: true, confirm: input.confirm });
  await dispatchEvent(env, db, projectId, "domain.created", domainEventData(row));
  return row;
}

/** Re-inspects Cloudflare and (with repair) creates anything missing. Safe to run repeatedly. */
export async function syncDomain(env: Env, db: Db, domainId: string, options: SyncOptions = {}): Promise<DomainRow> {
  const domain = await db.query.domains.findFirst({ where: eq(domains.id, domainId) });
  if (!domain) throw notFound("Domain not found");
  const api = cloudflareFromEnv(env, options.fetcher);
  const repair = options.repair ?? true;
  const errors: string[] = [];
  const patch: Partial<DomainRow> = {};

  // 1. Zone
  let zoneId = domain.zoneId;
  let zoneName = domain.zoneName;
  try {
    const zone = zoneId ? await cf.getZone(api, zoneId) : await cf.findZoneFor(api, domain.name);
    if (!zone) {
      patch.zoneStatus = "missing";
      errors.push(`No Cloudflare zone contains ${domain.name}.`);
    } else {
      zoneId = zone.id;
      zoneName = zone.name.toLowerCase();
      Object.assign(patch, { zoneId, zoneName, zoneStatus: zone.status, nameservers: JSON.stringify(zone.name_servers ?? []) });
    }
  } catch (error) {
    errors.push(messageOf(error));
  }

  const zoneActive = (patch.zoneStatus ?? domain.zoneStatus) === "active";
  if (zoneId && zoneName && zoneActive) {
    const ctx: StepContext = { env, api, domain: { ...domain, ...patch } as DomainRow, zoneId, zoneName, repair, confirm: Boolean(options.confirm), errors, patch };
    if (domain.sendingEnabled) {
      await sendingStep(ctx);
      await eventsStep(ctx);
    } else {
      patch.sendingStatus = "disabled";
      patch.eventsStatus = "disabled";
    }
    if (domain.receivingEnabled) await receivingStep(ctx);
    else if (domain.catchAllManaged || domain.routingDnsManaged || Object.keys(parseJson<Record<string, string>>(domain.routingRuleIds, {})).length) await teardownReceiving(ctx);
    else patch.receivingStatus = "disabled";
  } else if (zoneId && !zoneActive) {
    errors.push(zoneActivationMessage(patch.zoneStatus ?? domain.zoneStatus, parseJson<string[]>(patch.nameservers ?? domain.nameservers ?? "[]", [])));
  }

  const merged = { ...domain, ...patch };
  patch.status = overallStatus(merged);
  patch.lastError = errors.length ? errors.join(" ") : null;
  patch.lastCheckedAt = new Date();
  patch.updatedAt = new Date();
  await db.update(domains).set(patch).where(eq(domains.id, domain.id));
  const updated = (await db.query.domains.findFirst({ where: eq(domains.id, domain.id) }))!;
  if (updated.status !== domain.status) await dispatchEvent(env, db, domain.projectId, "domain.updated", domainEventData(updated));
  return updated;
}

export interface UpdateDomainInput {
  openTracking?: boolean;
  clickTracking?: boolean;
  sending?: boolean;
  receiving?: boolean;
  receivingAddresses?: string[];
  confirm?: boolean;
}

export async function updateDomain(env: Env, db: Db, projectId: string, domainId: string, input: UpdateDomainInput, options: SyncOptions = {}): Promise<DomainRow> {
  const domain = await getProjectDomain(db, projectId, domainId);
  const patch: Partial<DomainRow> = { updatedAt: new Date() };
  if (input.openTracking !== undefined) patch.openTracking = input.openTracking;
  if (input.clickTracking !== undefined) patch.clickTracking = input.clickTracking;
  if (input.receivingAddresses !== undefined) patch.receivingAddresses = JSON.stringify(normalizeAddresses(input.receivingAddresses, domain.name));
  if (input.sending !== undefined) patch.sendingEnabled = input.sending;
  if (input.receiving !== undefined) patch.receivingEnabled = input.receiving;

  const sendingAfter = patch.sendingEnabled ?? domain.sendingEnabled;
  const receivingAfter = patch.receivingEnabled ?? domain.receivingEnabled;
  if (!sendingAfter && !receivingAfter) throw badRequest("A domain needs sending, receiving, or both. Delete the domain instead.");
  const isApex = domain.name === domain.zoneName;
  const addresses = parseJson<string[]>(patch.receivingAddresses ?? domain.receivingAddresses, []);
  if (receivingAfter && !isApex && addresses.length === 0) throw badRequest("List at least one address to receive on this subdomain.");

  const turningOnReceiving = receivingAfter && !domain.receivingEnabled;
  if (turningOnReceiving && domain.zoneId && !input.confirm) await assertNoMxConflict(cloudflareFromEnv(env, options.fetcher), domain.zoneId, domain.name);

  const turningOffSending = domain.sendingEnabled && !sendingAfter;
  await db.update(domains).set(patch).where(eq(domains.id, domain.id));
  if (turningOffSending) await teardownSending(env, db, domain, options);

  const infraChanged = input.sending !== undefined || input.receiving !== undefined || input.receivingAddresses !== undefined;
  if (infraChanged) return syncDomain(env, db, domain.id, { ...options, repair: true, confirm: input.confirm });
  const updated = (await db.query.domains.findFirst({ where: eq(domains.id, domain.id) }))!;
  await dispatchEvent(env, db, projectId, "domain.updated", domainEventData(updated));
  return updated;
}

/**
 * Removes the domain. Cloudflare resources this app created are deleted; resources it
 * adopted (they existed before) are left in place. The row is deleted only after every
 * cleanup step succeeds, so a failure can be retried.
 */
export async function removeDomain(env: Env, db: Db, projectId: string, domainId: string, options: SyncOptions = {}): Promise<void> {
  const domain = await getProjectDomain(db, projectId, domainId);
  if (domain.zoneId && domain.zoneName) {
    const api = cloudflareFromEnv(env, options.fetcher);
    const errors: string[] = [];
    const patch: Partial<DomainRow> = {};
    await teardownReceiving({ env, api, domain, zoneId: domain.zoneId, zoneName: domain.zoneName, repair: true, confirm: false, errors, patch });
    if (errors.length) {
      await db.update(domains).set({ ...patch, lastError: errors.join(" "), updatedAt: new Date() }).where(eq(domains.id, domain.id));
      throw new AppError(502, "cloudflare_cleanup_failed", `Could not remove receiving configuration: ${errors.join(" ")}`);
    }
    try {
      await teardownSending(env, db, domain, options);
    } catch (error) {
      await db.update(domains).set({ ...patch, lastError: messageOf(error), updatedAt: new Date() }).where(eq(domains.id, domain.id));
      throw new AppError(502, "cloudflare_cleanup_failed", `Could not remove sending configuration: ${messageOf(error)}`);
    }
  }
  await db.delete(domains).where(eq(domains.id, domain.id));
  await dispatchEvent(env, db, projectId, "domain.deleted", domainEventData(domain));
}

export async function getProjectDomain(db: Db, projectId: string, domainId: string): Promise<DomainRow> {
  const domain = await db.query.domains.findFirst({ where: and(eq(domains.id, domainId), eq(domains.projectId, projectId)) });
  if (!domain) throw notFound("Domain not found");
  return domain;
}

// ---------------------------------------------------------------------------
// Provisioning steps
// ---------------------------------------------------------------------------

interface StepContext {
  env: Env;
  api: CloudflareApi;
  domain: DomainRow;
  zoneId: string;
  zoneName: string;
  repair: boolean;
  confirm: boolean;
  errors: string[];
  patch: Partial<DomainRow>;
}

async function sendingStep(ctx: StepContext): Promise<void> {
  const { api, domain, zoneId, patch } = ctx;
  try {
    const existing = (await cf.listSendingDomains(api, zoneId)).find((item) => item.name.toLowerCase() === domain.name);
    let sendingDomain = existing;
    if (!sendingDomain && ctx.repair) {
      try {
        sendingDomain = await cf.createSendingDomain(api, zoneId, domain.name);
        patch.sendingOrigin = "created";
      } catch (error) {
        // Created concurrently or already present under a different listing page: adopt it.
        if (error instanceof CloudflareError && error.status === 409) {
          sendingDomain = (await cf.listSendingDomains(api, zoneId)).find((item) => item.name.toLowerCase() === domain.name);
        } else throw error;
      }
    } else if (sendingDomain && !domain.sendingOrigin) {
      patch.sendingOrigin = "adopted";
    }
    if (!sendingDomain) {
      patch.sendingStatus = "not_started";
      return;
    }
    patch.sendingSubdomainTag = sendingDomain.tag;

    const required = await cf.getSendingDnsRecords(api, zoneId, sendingDomain.tag);
    const createdIds = parseJson<string[]>(patch.createdDnsRecordIds ?? domain.createdDnsRecordIds, []);
    const records: DomainRecord[] = [];
    for (const item of required) {
      if (!item.type || !item.name || !item.content) continue;
      const name = fqdn(item.name, ctx.zoneName);
      const type = item.type.toUpperCase() as DomainRecord["type"];
      const record: DomainRecord = { record: classify(name, type, item.content), name, type, value: item.content, ttl: "Auto", status: "pending", ...(item.priority !== undefined ? { priority: item.priority } : {}) };
      record.status = await ensureRecord(ctx, record, createdIds);
      records.push(record);
    }
    records.push(...(await dmarcRecord(ctx, records, createdIds)));
    patch.records = JSON.stringify(records);
    patch.createdDnsRecordIds = JSON.stringify(createdIds);

    const allVerified = records.length > 0 && records.every((r) => r.status === "verified");
    const anyFailed = records.some((r) => r.status === "failed");
    patch.sendingStatus = sendingDomain.enabled === false ? "pending" : allVerified ? "verified" : anyFailed ? "failed" : "pending";
    if (sendingDomain.enabled === false) ctx.errors.push("Cloudflare reports sending as disabled for this domain. Check Email Sending in the Cloudflare dashboard.");
  } catch (error) {
    patch.sendingStatus = "failed";
    ctx.errors.push(`Sending: ${messageOf(error)}`);
  }
}

/** Checks a required record exists in the zone and (with repair) creates it. */
async function ensureRecord(ctx: StepContext, record: DomainRecord, createdIds: string[]): Promise<RecordStatus> {
  const existing = await cf.listDnsRecords(ctx.api, ctx.zoneId, { name: record.name, type: record.type });
  if (existing.some((candidate) => recordMatches(candidate, record))) return "verified";
  // Never add a second SPF policy or a competing MX next to one that's already there:
  // two SPF records make SPF fail for every sender on the name, and mixed MX records split bounces.
  const conflict = conflictingRecord(existing, record);
  if (conflict) {
    ctx.errors.push(`${record.name} already has ${record.type === "MX" ? "an MX" : "an SPF"} record (${unquote(conflict.content)}) that differs from what Cloudflare Email Sending needs (${record.value}). Update that record to the required value, then click Verify.`);
    return "failed";
  }
  if (!ctx.repair) return "pending";
  try {
    const created = await cf.createDnsRecord(ctx.api, ctx.zoneId, { type: record.type, name: record.name, content: record.value, ...(record.priority !== undefined ? { priority: record.priority } : {}) });
    createdIds.push(created.id);
    return "verified";
  } catch (error) {
    ctx.errors.push(`DNS ${record.type} ${record.name}: ${messageOf(error)}`);
    return "failed";
  }
}

/** Adds a monitoring DMARC policy when neither the domain nor its zone has one. Never overrides an existing policy. */
async function dmarcRecord(ctx: StepContext, records: DomainRecord[], createdIds: string[]): Promise<DomainRecord[]> {
  if (records.some((r) => r.record === "DMARC")) return [];
  const candidates = [...new Set([`_dmarc.${ctx.domain.name}`, `_dmarc.${ctx.zoneName}`])];
  for (const name of candidates) {
    const existing = (await cf.listDnsRecords(ctx.api, ctx.zoneId, { name, type: "TXT" })).find((r) => unquote(r.content).toLowerCase().startsWith("v=dmarc1"));
    if (existing) return [{ record: "DMARC", name, type: "TXT", value: unquote(existing.content), ttl: "Auto", status: "verified" }];
  }
  const record: DomainRecord = { record: "DMARC", name: `_dmarc.${ctx.domain.name}`, type: "TXT", value: "v=DMARC1; p=none;", ttl: "Auto", status: "pending" };
  record.status = await ensureRecord(ctx, record, createdIds);
  return [record];
}

async function eventsStep(ctx: StepContext): Promise<void> {
  const { api, domain, patch, env } = ctx;
  if (!patch.sendingSubdomainTag && !domain.sendingSubdomainTag) {
    patch.eventsStatus = "not_started";
    return;
  }
  try {
    const queue = await cf.findQueue(api, env.EVENTS_QUEUE_NAME);
    if (!queue) {
      patch.eventsStatus = "failed";
      ctx.errors.push(`Delivery events: queue ${env.EVENTS_QUEUE_NAME} was not found. Deploy the Worker (which creates its queues) and click Verify again.`);
      return;
    }
    const subscriptions = await cf.listEventSubscriptions(api);
    const match = subscriptions.find((s) => s.source.type === "email.sending" && s.source.domain?.toLowerCase() === domain.name && s.destination.queue_id === queue.queue_id);
    if (match) {
      const complete = cf.SENDING_EVENTS.every((event) => match.events.includes(event));
      if ((!match.enabled || !complete) && ctx.repair) await cf.updateEventSubscription(api, match.id, { enabled: true, events: cf.SENDING_EVENTS });
      patch.eventSubscriptionId = match.id;
      patch.eventSubscriptionOrigin = domain.eventSubscriptionOrigin ?? (match.name.startsWith(SUBSCRIPTION_PREFIX) ? "created" : "adopted");
      patch.eventsStatus = match.enabled || ctx.repair ? "verified" : "pending";
      return;
    }
    if (!ctx.repair) {
      patch.eventsStatus = "pending";
      return;
    }
    const created = await cf.createEventSubscription(api, { name: `${SUBSCRIPTION_PREFIX}${domain.name.replace(/\./g, "-")}`.slice(0, 64), zoneId: ctx.zoneId, domain: domain.name, queueId: queue.queue_id });
    patch.eventSubscriptionId = created.id;
    patch.eventSubscriptionOrigin = "created";
    patch.eventsStatus = "verified";
  } catch (error) {
    patch.eventsStatus = "failed";
    ctx.errors.push(`Delivery events: ${messageOf(error)}`);
  }
}

async function receivingStep(ctx: StepContext): Promise<void> {
  const { api, domain, zoneId, patch, env } = ctx;
  const isApex = domain.name === ctx.zoneName;
  try {
    // MX preflight: never replace a third-party mail provider without explicit confirmation.
    const mx = await cf.listDnsRecords(api, zoneId, { name: domain.name, type: "MX" });
    const foreign = mx.filter((r) => !CLOUDFLARE_MX.test(r.content.replace(/\.$/, "")));
    if (foreign.length && !ctx.confirm && !domain.routingDnsManaged) {
      patch.receivingStatus = "failed";
      ctx.errors.push(`Receiving: ${domain.name} already has MX records for another mail provider (${foreign.map((r) => r.content).join(", ")}). Confirm to replace them.`);
      return;
    }
    const hasCloudflareMx = mx.some((r) => CLOUDFLARE_MX.test(r.content.replace(/\.$/, "")));
    if (!hasCloudflareMx) {
      if (!ctx.repair) {
        patch.receivingStatus = "pending";
        return;
      }
      await cf.enableRoutingDns(api, zoneId, isApex ? undefined : domain.name);
      patch.routingDnsManaged = true;
    }

    if (isApex) {
      const catchAll = await cf.getCatchAll(api, zoneId).catch(() => null);
      const ours = catchAll ? cf.ruleTargetsWorker(catchAll, env.WORKER_NAME) : false;
      if (!(catchAll?.enabled && ours)) {
        const occupied = catchAll?.enabled && !ours && (catchAll.actions ?? []).some((a) => a.type !== "drop");
        if (occupied && !ctx.confirm) {
          patch.receivingStatus = "failed";
          ctx.errors.push(`Receiving: the catch-all rule for ${domain.name} already ${describeRule(catchAll)}. Confirm to point it at CFMailOS instead.`);
          return;
        }
        if (!ctx.repair) {
          patch.receivingStatus = "pending";
          return;
        }
        await cf.setCatchAll(api, zoneId, cf.workerRule("CFMailOS inbound", env.WORKER_NAME));
        patch.catchAllManaged = true;
      }
    } else {
      await syncLiteralRules(ctx);
    }

    const after = await cf.listDnsRecords(api, zoneId, { name: domain.name, type: "MX" });
    const receivingRecords: DomainRecord[] = after
      .filter((r) => CLOUDFLARE_MX.test(r.content.replace(/\.$/, "")))
      .map((r) => ({ record: "Receiving", name: domain.name, type: "MX", value: r.content, ttl: "Auto", status: "verified", ...(r.priority !== undefined ? { priority: r.priority } : {}) }));
    const sendingRecords = parseJson<DomainRecord[]>(patch.records ?? domain.records, []).filter((r) => r.record !== "Receiving");
    patch.records = JSON.stringify([...sendingRecords, ...receivingRecords]);
    patch.receivingStatus = receivingRecords.length ? "verified" : "pending";
  } catch (error) {
    patch.receivingStatus = "failed";
    ctx.errors.push(`Receiving: ${messageOf(error)}`);
  }
}

async function syncLiteralRules(ctx: StepContext): Promise<void> {
  const { api, domain, zoneId, patch, env } = ctx;
  const wanted = new Set(parseJson<string[]>(patch.receivingAddresses ?? domain.receivingAddresses, []));
  const ruleIds = parseJson<Record<string, string>>(patch.routingRuleIds ?? domain.routingRuleIds, {});
  const rules = await cf.listRoutingRules(api, zoneId);
  for (const address of wanted) {
    const existing = rules.find((rule) => rule.matchers?.some((m) => m.type === "literal" && m.value?.toLowerCase() === address));
    if (existing) {
      if (!cf.ruleTargetsWorker(existing, env.WORKER_NAME)) ctx.errors.push(`Receiving: a routing rule for ${address} already exists and points elsewhere. Remove it in Cloudflare to receive it here.`);
      continue;
    }
    if (!ctx.repair) continue;
    const created = await cf.createRoutingRule(api, zoneId, cf.workerRule(`CFMailOS ${address}`, env.WORKER_NAME, address));
    const id = created.id ?? created.tag;
    if (id) ruleIds[address] = id;
  }
  for (const [address, id] of Object.entries(ruleIds)) {
    if (wanted.has(address)) continue;
    await cf.deleteRoutingRule(api, zoneId, id);
    delete ruleIds[address];
  }
  patch.routingRuleIds = JSON.stringify(ruleIds);
}

async function teardownReceiving(ctx: StepContext): Promise<void> {
  const { api, domain, zoneId, patch, env } = ctx;
  const isApex = domain.name === ctx.zoneName;
  try {
    for (const id of Object.values(parseJson<Record<string, string>>(domain.routingRuleIds, {}))) await cf.deleteRoutingRule(api, zoneId, id);
    patch.routingRuleIds = "{}";
    if (domain.catchAllManaged) {
      const current = await cf.getCatchAll(api, zoneId).catch(() => null);
      if (!current || cf.ruleTargetsWorker(current, env.WORKER_NAME)) {
        await cf.setCatchAll(api, zoneId, { name: "Catch-all", enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] });
      }
      patch.catchAllManaged = false;
    }
    if (domain.routingDnsManaged) {
      await cf.disableRoutingDns(api, zoneId, isApex ? undefined : domain.name);
      patch.routingDnsManaged = false;
    }
    patch.records = JSON.stringify(parseJson<DomainRecord[]>(patch.records ?? domain.records, []).filter((r) => r.record !== "Receiving"));
    patch.receivingStatus = "disabled";
  } catch (error) {
    ctx.errors.push(`Receiving cleanup: ${messageOf(error)}`);
  }
}

async function teardownSending(env: Env, db: Db, domain: DomainRow, options: SyncOptions): Promise<void> {
  if (!domain.zoneId) return;
  const api = cloudflareFromEnv(env, options.fetcher);
  if (domain.eventSubscriptionId && domain.eventSubscriptionOrigin === "created") await cf.deleteEventSubscription(api, domain.eventSubscriptionId);
  if (domain.sendingSubdomainTag && domain.sendingOrigin === "created") await cf.deleteSendingDomain(api, domain.zoneId, domain.sendingSubdomainTag);
  for (const id of parseJson<string[]>(domain.createdDnsRecordIds, [])) await cf.deleteDnsRecord(api, domain.zoneId, id);
  await db.update(domains).set({
    sendingStatus: "disabled", eventsStatus: "disabled", sendingSubdomainTag: null, sendingOrigin: null,
    eventSubscriptionId: null, eventSubscriptionOrigin: null, createdDnsRecordIds: "[]",
    records: JSON.stringify(parseJson<DomainRecord[]>(domain.records, []).filter((r) => r.record === "Receiving")),
    updatedAt: new Date(),
  }).where(eq(domains.id, domain.id));
}

async function assertNoMxConflict(api: CloudflareApi, zoneId: string, name: string): Promise<void> {
  const mx = await cf.listDnsRecords(api, zoneId, { name, type: "MX" });
  const foreign = mx.filter((r) => !CLOUDFLARE_MX.test(r.content.replace(/\.$/, "")));
  if (foreign.length) {
    throw new AppError(409, "mx_conflict", `${name} already receives mail through another provider (${foreign.map((r) => r.content).join(", ")}). Enabling receiving replaces those MX records and that provider will stop getting mail.`, { mx: foreign.map((r) => ({ content: r.content, priority: r.priority })) });
  }
}

// ---------------------------------------------------------------------------
// Helpers (exported for tests)
// ---------------------------------------------------------------------------

export function overallStatus(d: Pick<DomainRow, "zoneStatus" | "sendingEnabled" | "sendingStatus" | "receivingEnabled" | "receivingStatus">): DomainStatus {
  if (!d.zoneStatus || d.zoneStatus === "missing") return "not_started";
  if (d.zoneStatus !== "active") return "pending";
  const parts: string[] = [];
  if (d.sendingEnabled) parts.push(d.sendingStatus);
  if (d.receivingEnabled) parts.push(d.receivingStatus);
  if (parts.every((s) => s === "verified")) return "verified";
  if (parts.some((s) => s === "verified")) return "partially_verified";
  if (parts.some((s) => s === "failed")) return "failed";
  if (parts.every((s) => s === "not_started")) return "not_started";
  return "pending";
}

export function fqdn(name: string, zoneName: string): string {
  const value = name.trim().toLowerCase().replace(/\.$/, "");
  if (value === "@" || value === "") return zoneName;
  if (value === zoneName || value.endsWith(`.${zoneName}`)) return value;
  return `${value}.${zoneName}`;
}

export function unquote(content: string): string {
  // TXT content may come back quoted and split into 255-char chunks: "abc" "def".
  const chunks = content.match(/"((?:[^"\\]|\\.)*)"/g);
  if (chunks?.length) return chunks.map((c) => c.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
  return content;
}

export function recordMatches(candidate: { type: string; content: string; priority?: number }, required: { type: string; value: string; priority?: number }): boolean {
  if (candidate.type.toUpperCase() !== required.type.toUpperCase()) return false;
  if (required.type === "TXT") return normalizeTxt(unquote(candidate.content)) === normalizeTxt(unquote(required.value));
  const host = (value: string) => value.trim().toLowerCase().replace(/\.$/, "");
  if (host(candidate.content) !== host(required.value)) return false;
  return required.type !== "MX" || required.priority === undefined || candidate.priority === required.priority;
}

/** An existing record that must be edited rather than joined by another one: an SPF policy or an MX on the same name. */
export function conflictingRecord<T extends { type: string; content: string }>(existing: T[], required: { type: string; value: string }): T | undefined {
  const type = required.type.toUpperCase();
  if (type === "MX") return existing.find((r) => r.type.toUpperCase() === "MX");
  if (type === "TXT" && /^v=spf1\b/i.test(unquote(required.value).trim())) {
    return existing.find((r) => r.type.toUpperCase() === "TXT" && /^v=spf1\b/i.test(unquote(r.content).trim()));
  }
  return undefined;
}

function normalizeTxt(value: string): string {
  return value.replace(/\s+/g, " ").replace(/\s*;\s*/g, ";").trim();
}

function classify(name: string, type: string, content: string): DomainRecord["record"] {
  const lowered = unquote(content).toLowerCase();
  if (name.includes("._domainkey.")) return "DKIM";
  if (name.startsWith("_dmarc.")) return "DMARC";
  if (type === "TXT" && lowered.startsWith("v=spf1")) return "SPF";
  if (type === "MX") return "SPF";
  return "Return-Path";
}

export function suggestZone(name: string): string {
  const labels = name.split(".");
  // Common two-label public suffixes (co.uk, com.au, ...) need three labels for the registrable domain.
  const twoLabelSuffix = /^(co|com|net|org|gov|edu|ac|ltd|plc)\.[a-z]{2}$/.test(labels.slice(-2).join("."));
  return labels.slice(twoLabelSuffix ? -3 : -2).join(".");
}

function normalizeAddresses(addresses: string[], domainName: string): string[] {
  const out = new Set<string>();
  for (const raw of addresses) {
    const value = raw.trim().toLowerCase();
    if (!value) continue;
    const address = value.includes("@") ? value : `${value}@${domainName}`;
    if (!isEmail(address) || !address.endsWith(`@${domainName}`)) throw badRequest(`${raw} is not an address on ${domainName}.`);
    out.add(address);
  }
  return [...out];
}

function describeRule(rule: cf.RoutingRule | null): string {
  const action = rule?.actions?.[0];
  if (!action) return "has an action configured";
  if (action.type === "forward") return `forwards to ${action.value?.join(", ") ?? "another address"}`;
  if (action.type === "worker") return `sends mail to the Worker ${action.value?.join(", ") ?? ""}`.trim();
  return `uses the ${action.type} action`;
}

function zoneActivationMessage(status: string | null, nameservers: string[]): string {
  if (status === "missing") return "The Cloudflare zone for this domain no longer exists.";
  const ns = nameservers.length ? ` Set the nameservers at your registrar to ${nameservers.join(" and ")}.` : "";
  return `The Cloudflare zone is ${status ?? "not active"} yet.${ns} Then click Verify.`;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function domainEventData(domain: DomainRow) {
  return {
    id: domain.id,
    name: domain.name,
    status: domain.status,
    created_at: domain.createdAt.toISOString(),
    region: "cloudflare",
    records: parseJson<DomainRecord[]>(domain.records, []),
  };
}

export function componentStatus(value: string): ComponentStatus {
  return (["disabled", "not_started", "pending", "verified", "failed"].includes(value) ? value : "pending") as ComponentStatus;
}
