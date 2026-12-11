/**
 * End-to-end checks of the Resend-compatible API using the official Resend SDK.
 * The SDK runs inside the Workers test runtime; its fetch calls are routed to the
 * CFMailOS Worker under test (SELF), so the real routing, auth, D1 and R2 code runs.
 */
import { env, SELF } from "cloudflare:test";
import { Resend } from "resend";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../src/worker/db/client";
import { domains, emails } from "../src/worker/db/schema";

const BASE = "http://localhost:5173";
let cookie = "";
let projectId = "";
let resend: Resend;
let fullKey = "";

const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  return url.startsWith(BASE) ? SELF.fetch(input, init) : realFetch(input, init);
}) as typeof fetch;

async function dashboard<T = Record<string, unknown>>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: T; headers: Headers }> {
  const response = await SELF.fetch(`${BASE}/app-api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { "x-cfmailos": "1", "content-type": "application/json", cookie, ...(projectId ? { "x-project-id": projectId } : {}), ...init.headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as T, headers: response.headers };
}

beforeAll(async () => {
  const setup = await dashboard("/auth/setup", { body: { email: "owner@example.com", name: "Owner", projectName: "Test project", setupToken: env.SETUP_TOKEN } });
  expect(setup.status).toBe(200);
  cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
  const me = await dashboard<{ projects: { id: string }[] }>("/me");
  projectId = me.body.projects[0]!.id;

  // A domain that Cloudflare has already verified (the Cloudflare API isn't reachable in tests).
  await getDb(env).insert(domains).values({
    id: crypto.randomUUID(), projectId, name: "send.example.com", zoneId: "zone", zoneName: "example.com", zoneStatus: "active",
    status: "verified", sendingStatus: "verified", eventsStatus: "verified", lastCheckedAt: new Date(),
  });

  const key = await dashboard<{ token: string }>("/api-keys", { body: { name: "Full", permission: "full_access" } });
  fullKey = key.body.token;
  resend = new Resend(fullKey, { baseUrl: BASE });
});

describe("dashboard API", () => {
  it("filters email dates before pagination with inclusive start and exclusive end", async () => {
    const ids: string[] = [];
    for (const timestamp of ["2025-01-01T05:59:59.999Z", "2025-01-01T06:00:00.000Z", "2025-01-02T05:59:59.999Z", "2025-01-02T06:00:00.000Z"]) {
      const result = await resend.emails.send({ from: "hello@send.example.com", to: "test@example.com", subject: "Date scope fixture", text: "Example" });
      expect(result.error).toBeNull();
      const id = result.data!.id;
      ids.push(id);
      await getDb(env).update(emails).set({ createdAt: new Date(timestamp) }).where(eq(emails.id, id));
    }
    type Result = { data: { id: string }[]; hasMore: boolean };
    const params = new URLSearchParams({ q: "Date scope fixture", startAt: "2025-01-01T06:00:00.000Z", endBefore: "2025-01-02T06:00:00.000Z", limit: "1" });
    const first = await dashboard<Result>(`/emails?${params}`);
    expect(first.status).toBe(200);
    expect(first.body.data.map((email) => email.id)).toEqual([ids[2]]);
    expect(first.body.hasMore).toBe(true);
    params.set("after", first.body.data[0]!.id);
    const second = await dashboard<Result>(`/emails?${params}`);
    expect(second.body.data.map((email) => email.id)).toEqual([ids[1]]);
    expect(second.body.hasMore).toBe(false);
    expect((await dashboard("/emails?startAt=not-a-date")).status).toBe(422);
    params.set("endBefore", params.get("startAt")!);
    expect((await dashboard(`/emails?${params}`)).status).toBe(422);
  });
  it("rejects state-changing requests without the CSRF header", async () => {
    const response = await SELF.fetch(`${BASE}/app-api/auth/logout`, { method: "POST", headers: { cookie } });
    expect(response.status).toBe(403);
  });

  it("rejects a second setup", async () => {
    const again = await dashboard("/auth/setup", { body: { email: "x@example.com", setupToken: env.SETUP_TOKEN } });
    expect(again.status).toBeGreaterThanOrEqual(400);
  });

  it("issues a magic link in local development and signs in with it once", async () => {
    const response = await SELF.fetch(`${BASE}/app-api/auth/login`, { method: "POST", headers: { "x-cfmailos": "1", "content-type": "application/json" }, body: JSON.stringify({ email: "owner@example.com" }) });
    const { devLink } = (await response.json()) as { devLink?: string };
    expect(devLink).toMatch(/\/auth\/verify#token=/);
    const token = new URL(devLink!).hash.split("token=")[1]!;
    const first = await dashboard("/auth/verify", { body: { token }, headers: { cookie: "" } });
    expect(first.status).toBe(200);
    const second = await dashboard("/auth/verify", { body: { token }, headers: { cookie: "" } });
    expect(second.status).toBeGreaterThanOrEqual(400);
  });
});

describe("Resend API compatibility", () => {
  it("returns Resend error shapes for bad keys", async () => {
    // Locally the API shares the dashboard host, so a key-less GET would get the dashboard; use a POST.
    const missing = await SELF.fetch(`${BASE}/emails`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ statusCode: 401, name: "missing_api_key" });

    const { error } = await new Resend("re_not_a_real_key", { baseUrl: BASE }).domains.list();
    expect(error).toMatchObject({ statusCode: 403, name: "invalid_api_key" });
  });

  it("refuses to send from a domain that isn't verified", async () => {
    const { data, error } = await resend.emails.send({ from: "a@unverified.example.org", to: "b@example.com", subject: "Hi", text: "Hi" });
    expect(data).toBeNull();
    expect(error).toMatchObject({ statusCode: 403, name: "validation_error" });
  });

  it("sends, retrieves and lists an email", async () => {
    const { data, error } = await resend.emails.send({
      from: "Acme <hello@send.example.com>",
      to: ["customer@example.com"],
      subject: "Your receipt",
      html: "<p>Thanks</p>",
      text: "Thanks",
      tags: [{ name: "category", value: "receipt" }],
      attachments: [{ filename: "receipt.txt", content: btoa("total: 10") }],
    });
    expect(error).toBeNull();
    expect(data!.id).toMatch(/^[0-9a-f-]{36}$/);

    const fetched = await resend.emails.get(data!.id);
    expect(fetched.error).toBeNull();
    expect(fetched.data).toMatchObject({ object: "email", id: data!.id, subject: "Your receipt", to: ["customer@example.com"], html: "<p>Thanks</p>", text: "Thanks" });
    expect(["queued", "sent"]).toContain(fetched.data!.last_event);

    const list = await resend.emails.list({ limit: 10 });
    expect(list.data).toMatchObject({ object: "list" });
    expect(list.data!.data.some((e) => e.id === data!.id)).toBe(true);
  });

  it("honours idempotency keys", async () => {
    const payload = { from: "hello@send.example.com", to: "c@example.com", subject: "Once", text: "Once" };
    const first = await resend.emails.send(payload, { idempotencyKey: "order-1" });
    const replay = await resend.emails.send(payload, { idempotencyKey: "order-1" });
    expect(replay.data!.id).toBe(first.data!.id);
    const conflict = await resend.emails.send({ ...payload, subject: "Different" }, { idempotencyKey: "order-1" });
    expect(conflict.error).toMatchObject({ statusCode: 409, name: "invalid_idempotent_request" });
  });

  it("sends batches", async () => {
    const { data, error } = await resend.batch.send([
      { from: "hello@send.example.com", to: "d@example.com", subject: "One", text: "1" },
      { from: "hello@send.example.com", to: "e@example.com", subject: "Two", text: "2" },
    ]);
    expect(error).toBeNull();
    expect(data!.data).toHaveLength(2);
  });

  it("skips suppressed recipients", async () => {
    const added = await resend.suppressions.add({ email: "blocked@example.com" });
    expect(added.error).toBeNull();
    const sent = await resend.emails.send({ from: "hello@send.example.com", to: "blocked@example.com", subject: "Nope", text: "x" });
    const fetched = await resend.emails.get(sent.data!.id);
    expect(fetched.data!.last_event).toBe("suppressed");

    const got = await resend.suppressions.get("blocked@example.com");
    expect(got.data).toMatchObject({ object: "suppression", email: "blocked@example.com", origin: "manual" });
    const removed = await resend.suppressions.remove("blocked@example.com");
    expect(removed.error).toBeNull();
  });

  it("lists domains in Resend's shape", async () => {
    const { data } = await resend.domains.list();
    expect(data!.data[0]).toMatchObject({ name: "send.example.com", status: "verified", capabilities: { sending: "enabled", receiving: "disabled" } });
  });

  it("manages API keys and restricts sending-only keys", async () => {
    const created = await resend.apiKeys.create({ name: "Sender", permission: "sending_access" });
    expect(created.data!.token).toMatch(/^re_/);
    const sender = new Resend(created.data!.token, { baseUrl: BASE });
    const sent = await sender.emails.send({ from: "hello@send.example.com", to: "f@example.com", subject: "Hi", text: "Hi" });
    expect(sent.error).toBeNull();
    const denied = await sender.domains.list();
    expect(denied.error).toMatchObject({ statusCode: 401, name: "restricted_api_key" });

    const list = await resend.apiKeys.list();
    expect(list.data!.data.map((k) => k.name)).toContain("Sender");
    const removed = await resend.apiKeys.remove(created.data!.id);
    expect(removed.error).toBeNull();
    const after = await sender.emails.send({ from: "hello@send.example.com", to: "f@example.com", subject: "Hi", text: "Hi" });
    expect(after.error).toMatchObject({ statusCode: 403 });
  });

  it("manages webhooks", async () => {
    const created = await resend.webhooks.create({ endpoint: "https://example.com/hooks/email", events: ["email.bounced", "email.delivered"] });
    expect(created.error).toBeNull();
    expect(created.data!.signing_secret).toMatch(/^whsec_/);
    const got = await resend.webhooks.get(created.data!.id);
    expect(got.data).toMatchObject({ object: "webhook", endpoint: "https://example.com/hooks/email" });
    const updated = await resend.webhooks.update(created.data!.id, { status: "disabled" });
    expect(updated.error).toBeNull();
    const removed = await resend.webhooks.remove(created.data!.id);
    expect(removed.error).toBeNull();

    const insecure = await resend.webhooks.create({ endpoint: "http://10.0.0.1/hook", events: ["email.sent"] });
    expect(insecure.error).not.toBeNull();
  });

  it("answers unsupported endpoints with a clear 404", async () => {
    const { error } = await resend.contacts.list();
    expect(error).toMatchObject({ statusCode: 404 });
  });
});
