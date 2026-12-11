# Migrating an app from Resend

CFMailOS implements a subset of Resend's HTTP API. Keep the SDK for supported flows and check the table below before migrating.

## Steps

1. In CFMailOS, add the sending domain under **Domains** and wait for it to show **Verified**. If Resend's SPF or MX records are still on the same name (Resend puts them on `send.<your domain>`), CFMailOS doesn't add a second, conflicting record. It reports the conflict and shows the value to use. Update or remove the old record once you've stopped sending through Resend, then click **Verify**.
2. Create an API key under **API keys**. Use **Sending only** for apps that only send.
3. If the app uses webhooks, configure the instance hostname allowlist, add the endpoint under **Webhooks**, and replace the app's signing secret with the new one.
4. Change the app's environment:

   ```bash
   RESEND_API_KEY=re_your_cfmailos_key
   RESEND_BASE_URL=https://api.mail.example.com   # your API_URL
   ```

   The Node SDK reads `RESEND_BASE_URL` automatically. You can also pass it explicitly: `new Resend(key, { baseUrl })`. For other SDKs or raw HTTP, replace `https://api.resend.com` with your `API_URL`.

5. Send a test email and check it under **Emails**.

## Compatibility

| Feature | Status |
| --- | --- |
| `POST /emails`: html, text, cc, bcc, reply_to, headers, tags, attachments (inline `content`), inline images (`content_id`) | Supported. Remote attachment `path` is not supported. |
| `Idempotency-Key` header | Supported (24 hours) |
| `POST /emails/batch`, strict and permissive validation | Supported (no attachments, as with Resend) |
| `GET /emails`, `GET /emails/:id` | Supported |
| Domains: create, list, get, update tracking, verify, delete | Supported. `region` is reported as `cloudflare`. |
| API keys: create, list, delete | Supported |
| Webhooks: create, list, get, update, delete, rotate secret | Supported |
| Webhook signatures (`svix-*` and `webhook-*` headers) | Supported |
| Suppressions | Supported |
| Received email: list, get, attachments, raw download | Supported |
| `scheduled_at`, `PATCH /emails/:id`, cancel | Not supported (422) |
| Templates, contacts, audiences/segments, broadcasts, topics | Not supported (404) |

## Differences to expect

- **Limits come from Cloudflare.** Sending volume and rate limits are your Cloudflare Email Sending limits, not Resend's.
- **One reply-to address.** Cloudflare accepts a single Reply-To; extra addresses are ignored.
- **Delivery events** arrive a few seconds to a minute after sending, through Cloudflare's event subscription.
- **Tracking** is off by default per domain. Turn on open and click tracking on the domain page.
