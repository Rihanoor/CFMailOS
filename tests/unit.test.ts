import { Webhook as StandardWebhook } from "standardwebhooks";
import { Webhook } from "svix";
import { describe, expect, it } from "vitest";
import { formatAddress, isEmail, normalizeDomainName, parseAddress } from "../src/worker/lib/address";
import { decryptString, encryptString, signValue, verifySignedValue } from "../src/worker/lib/crypto";
import { addOpenPixel, rewriteLinks } from "../src/worker/lib/tracking";
import { conflictingRecord, fqdn, overallStatus, recordMatches, suggestZone, unquote } from "../src/worker/services/domains";
import { parseSendEmail } from "../src/worker/services/email-input";
import { toCloudflareMessage } from "../src/worker/services/emails";
import { generateSigningSecret, signPayload, validateWebhookEndpoint } from "../src/worker/services/webhooks";

it("requires a configured webhook host outside development", () => {
  const target = "https://hooks.example.com/events";
  expect(() => validateWebhookEndpoint({ WEBHOOK_ALLOWED_HOSTS: "" }, target)).toThrow(/allowlist/i);
  expect(validateWebhookEndpoint({ WEBHOOK_ALLOWED_HOSTS: "hooks.example.com" }, target)).toBe(target);
});

it("passes raw PDF and inline PNG bytes to the Cloudflare email binding", async () => {
  const html = '<img src="cid:logo" alt="Logo">';
  const pdf = Uint8Array.of(37, 80, 68, 70, 45, 255);
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const message = await parseSendEmail({
    from: "billing@example.com", to: "user@example.com", subject: "Invoice", html,
    attachments: [
      { filename: "invoice.pdf", content: btoa(String.fromCharCode(...pdf)) },
      { filename: "logo.png", content: btoa(String.fromCharCode(...png)), content_id: "logo", content_type: "image/png" },
    ],
  });
  expect(toCloudflareMessage(message, html)).toMatchObject({ html, attachments: [
    { filename: "invoice.pdf", type: "application/pdf", disposition: "attachment", content: pdf },
    { filename: "logo.png", type: "image/png", disposition: "inline", contentId: "logo", content: png },
  ] });
});

describe("addresses", () => {
  it("parses plain, named and quoted addresses", () => {
    expect(parseAddress("a@example.com")).toEqual({ email: "a@example.com" });
    expect(parseAddress("Acme <hello@example.com>")).toEqual({ email: "hello@example.com", name: "Acme" });
    expect(parseAddress('"Acme, Inc" <hello@example.com>')).toEqual({ email: "hello@example.com", name: "Acme, Inc" });
    expect(parseAddress("not an address")).toBeNull();
    expect(isEmail("a@b")).toBe(false);
  });

  it("quotes display names that need it", () => {
    expect(formatAddress({ email: "a@example.com", name: "Acme, Inc" })).toBe('"Acme, Inc" <a@example.com>');
    expect(formatAddress({ email: "a@example.com", name: "Acme" })).toBe("Acme <a@example.com>");
  });

  it("normalizes domain names", () => {
    expect(normalizeDomainName(" Send.Example.COM. ")).toBe("send.example.com");
    expect(normalizeDomainName("localhost")).toBeNull();
    expect(normalizeDomainName("bad_domain.com")).toBeNull();
  });
});

describe("domain helpers", () => {
  it("builds fully qualified names", () => {
    expect(fqdn("@", "example.com")).toBe("example.com");
    expect(fqdn("send", "example.com")).toBe("send.example.com");
    expect(fqdn("send.example.com.", "example.com")).toBe("send.example.com");
  });

  it("joins quoted TXT chunks", () => {
    expect(unquote('"v=DKIM1; p=abc" "def"')).toBe("v=DKIM1; p=abcdef");
    expect(unquote("v=spf1 -all")).toBe("v=spf1 -all");
  });

  it("matches DNS records loosely on formatting, strictly on content", () => {
    expect(recordMatches({ type: "TXT", content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' }, { type: "TXT", value: "v=spf1 include:_spf.mx.cloudflare.net ~all" })).toBe(true);
    expect(recordMatches({ type: "CNAME", content: "Target.Example.net." }, { type: "CNAME", value: "target.example.net" })).toBe(true);
    expect(recordMatches({ type: "MX", content: "mx.example.net", priority: 20 }, { type: "MX", value: "mx.example.net", priority: 10 })).toBe(false);
    expect(recordMatches({ type: "TXT", content: "v=spf1 -all" }, { type: "CNAME", value: "v=spf1 -all" })).toBe(false);
  });

  it("flags an existing SPF or MX record instead of adding a second one", () => {
    const spf = { type: "TXT", value: "v=spf1 include:_spf.mx.cloudflare.net ~all" };
    expect(conflictingRecord([{ type: "TXT", content: '"v=spf1 include:amazonses.com ~all"' }], spf)?.content).toContain("amazonses");
    expect(conflictingRecord([{ type: "TXT", content: "google-site-verification=abc" }], spf)).toBeUndefined();
    expect(conflictingRecord([{ type: "MX", content: "feedback-smtp.us-east-1.amazonses.com" }], { type: "MX", value: "cf-bounce.example.net" })).toBeDefined();
    expect(conflictingRecord([{ type: "TXT", content: "v=DKIM1; p=old" }], { type: "TXT", value: "v=DKIM1; p=new" })).toBeUndefined();
  });

  it("suggests the registrable zone", () => {
    expect(suggestZone("send.example.com")).toBe("example.com");
    expect(suggestZone("mail.app.example.co.uk")).toBe("example.co.uk");
  });

  it("derives the overall status from its parts", () => {
    const base = { zoneStatus: "active", sendingEnabled: true, sendingStatus: "verified", receivingEnabled: false, receivingStatus: "not_started" };
    expect(overallStatus(base)).toBe("verified");
    expect(overallStatus({ ...base, receivingEnabled: true, receivingStatus: "pending" })).toBe("partially_verified");
    expect(overallStatus({ ...base, sendingStatus: "failed" })).toBe("failed");
    expect(overallStatus({ ...base, zoneStatus: "pending" })).toBe("pending");
    expect(overallStatus({ ...base, zoneStatus: null })).toBe("not_started");
  });
});

describe("crypto", () => {
  it("round-trips encrypted strings and rejects the wrong key", async () => {
    const stored = await encryptString("secret-a", "whsec_hello");
    expect(await decryptString("secret-a", stored)).toBe("whsec_hello");
    await expect(decryptString("secret-b", stored)).rejects.toThrow();
  });

  it("verifies signed values only for the same purpose", async () => {
    const sig = await signValue("s", "open", "email-1");
    expect(await verifySignedValue("s", "open", "email-1", sig)).toBe(true);
    expect(await verifySignedValue("s", "click", "email-1", sig)).toBe(false);
  });
});

describe("tracking", () => {
  it("rewrites http links, leaves mailto and opted-out links alone", async () => {
    const html = '<a href="https://example.com/a?x=1&amp;y=2">A</a> <a href="mailto:x@example.com">M</a> <a data-cfm-notrack href="https://example.com/b">B</a>';
    const result = await rewriteLinks(html, "em1", "https://api.test", "secret");
    expect(result.links).toEqual(["https://example.com/a?x=1&y=2"]);
    expect(result.html).toContain('href="https://api.test/t/c/em1/0/');
    expect(result.html).toContain("mailto:x@example.com");
    expect(result.html).toContain('href="https://example.com/b"');
  });

  it("puts the open pixel before </body>", async () => {
    const html = await addOpenPixel("<html><body><p>Hi</p></body></html>", "em1", "https://api.test", "secret");
    expect(html).toMatch(/<img src="https:\/\/api\.test\/t\/o\/em1\/[^"]+"[^>]*\/><\/body>/);
  });
});

describe("webhook signatures", () => {
  it("are accepted by svix and by the library behind resend.webhooks.verify", async () => {
    const secret = generateSigningSecret();
    const body = JSON.stringify({ type: "email.delivered", data: { email_id: "abc" } });
    const id = "msg_test";
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signPayload(secret, id, timestamp, body);
    const svixHeaders = { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": signature };
    expect(() => new Webhook(secret).verify(body, svixHeaders)).not.toThrow();
    expect(() => new Webhook(secret).verify(`${body} `, svixHeaders)).toThrow();
    // resend.webhooks.verify() wraps standardwebhooks with the webhook-* header names.
    const verified = new StandardWebhook(secret).verify(body, { "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": signature });
    expect(verified).toEqual(JSON.parse(body));
  });
});

describe("send email input", () => {
  const base = { from: "Acme <hello@send.example.com>", to: "a@example.com", subject: "Hi", html: "<p>Hi</p>" };

  it("requires inline bytes instead of fetching remote attachments", async () => {
    let requestMade = false;
    const fetcher = (async () => { requestMade = true; return new Response("example"); }) as typeof fetch;
    await expect(parseSendEmail({ ...base, attachments: [{ path: "https://example.com/file.txt" }] }, { fetcher })).rejects.toThrow(/attachments.*content/i);
    expect(requestMade).toBe(false);
  });

  it("normalizes the Resend payload", async () => {
    const email = await parseSendEmail({ ...base, cc: ["b@example.com"], reply_to: "Support <s@example.com>", tags: [{ name: "kind", value: "receipt" }], attachments: [{ filename: "a.txt", content: btoa("hello") }] });
    expect(email.from).toEqual({ email: "hello@send.example.com", name: "Acme" });
    expect(email.to).toEqual([{ email: "a@example.com" }]);
    expect(email.replyTo).toEqual([{ email: "s@example.com", name: "Support" }]);
    expect(email.attachments[0]).toMatchObject({ filename: "a.txt", contentType: "text/plain", size: 5 });
  });

  it("accepts Buffer-style attachment content", async () => {
    const email = await parseSendEmail({ ...base, attachments: [{ filename: "a.bin", content: { type: "Buffer", data: [104, 105] } }] });
    expect(email.attachments[0]!.size).toBe(2);
  });

  it("rejects unsupported or invalid input", async () => {
    await expect(parseSendEmail({ ...base, scheduled_at: "in 1 hour" })).rejects.toThrow(/schedul/i);
    await expect(parseSendEmail({ ...base, html: undefined })).rejects.toThrow();
    await expect(parseSendEmail({ ...base, to: Array.from({ length: 51 }, (_, i) => `u${i}@example.com`) })).rejects.toThrow(/50/);
    await expect(parseSendEmail({ ...base, headers: { From: "x@example.com" } })).rejects.toThrow();
    await expect(parseSendEmail({ ...base, attachments: [{ filename: "a.txt", content: btoa("x") }] }, { batch: true })).rejects.toThrow(/attachment/i);
  });
});
