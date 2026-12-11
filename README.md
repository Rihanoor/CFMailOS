# CFMailOS

Send your SaaS app’s transactional email from your Cloudflare account, without a separate Resend subscription.

CFMailOS is an open-source alternative for product email such as sign-in links, receipts, and notifications. Connect a domain or sending subdomain you control, such as `send.example.com`, then give your app a project API key. If your app uses the supported parts of the Resend API, you can keep the SDK and change its base URL and key. Cloudflare handles delivery; CFMailOS runs the API and dashboard in your account.

> CFMailOS is an independent open-source project. It is not affiliated with Cloudflare or Resend.

## What it costs

[Cloudflare Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) starts at **$5 USD per account per month**. [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/platform/pricing/) includes **3,000 outbound emails per month** on that plan, then charges **$0.35 per 1,000 emails**. Other Cloudflare resources can incur usage charges. CFMailOS does not add a subscription fee. Compare with [Resend’s free and paid plans](https://resend.com/pricing?product=transactional) before switching: if your app fits Resend’s free plan and you don’t want to operate email infrastructure, staying on it may make more sense.

## What it does

- **Domains and subdomains.** Add `example.com` or `send.example.com`. CFMailOS finds the Cloudflare zone (or adds it), onboards the domain to Email Sending, writes the DKIM/SPF/DMARC records, subscribes to delivery events and, if you want, turns on receiving. Nothing to copy into DNS by hand.
- **Resend API.** `POST /emails`, batch sends, idempotency keys, attachments, tags, custom headers, domains, API keys, webhooks, suppressions and received email, with Resend's request and response shapes and error format.
- **Delivery tracking.** Delivered, delayed, bounced, complained and failed events from Cloudflare, plus optional open and click tracking. Hard bounces and complaints are suppressed automatically.
- **Receiving.** Incoming mail is stored (body, attachments, raw `.eml`), fires an `email.received` webhook, can be forwarded to another inbox, and is viewable in the dashboard.
- **Webhooks.** Signed exactly like Resend's (Svix / Standard Webhooks), so `resend.webhooks.verify()` works unchanged. Automatic retries for about 28 hours.
- **Projects and teams.** One project per app. Members sign in with magic links and get the owner, admin or developer role.
- **Retention.** Email bodies, attachments and logs are deleted after a per-project number of days.

Not included: scheduled sends, templates, contacts, audiences and broadcasts.

## Dashboard

![CFMailOS project overview with three steps to the first send](docs/screenshots/project-setup.png)

[Connect a sending domain](docs/screenshots/connect-domain.png) · [Send from the dashboard](docs/screenshots/send-email.png) · [Send with the Resend SDK](docs/screenshots/first-send-quickstart.png)

Screenshots are from a local instance with example data.

## Guides

- [Set up and deploy on Cloudflare](docs/SETUP.md)
- [Connect a sending domain and verify your first email](docs/FIRST_EMAIL.md)
- [Migrate a Resend integration and check compatibility](docs/MIGRATE_FROM_RESEND.md)

## Use it from an app

```bash
RESEND_API_KEY=re_your_cfmailos_key
RESEND_BASE_URL=https://api.mail.example.com
```

```ts
import { Resend } from "resend";

const resend = new Resend(process.env.RESEND_API_KEY, { baseUrl: process.env.RESEND_BASE_URL });
await resend.emails.send({
  from: "Acme <hello@send.example.com>",
  to: "customer@example.com",
  subject: "Welcome",
  html: "<p>Welcome aboard.</p>",
});
```

See [Migrating from Resend](docs/MIGRATE_FROM_RESEND.md) for details.

## Run it

- [Setup and deployment](docs/SETUP.md): Cloudflare resources, API token permissions, secrets, hostnames, first sign-in.
- Local development:

  ```bash
  pnpm install
  cp .dev.vars.example .dev.vars
  pnpm cf:typegen
  pnpm dev
  ```

  Open http://localhost:5173 and create the owner account with the `SETUP_TOKEN` from `.dev.vars`. In local development, sign-in and invite links are shown on screen instead of emailed, and sending uses Wrangler's local email simulator. Managing real domains needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in `.dev.vars`.

## Checks

```bash
pnpm typecheck
pnpm test
pnpm build
```

The tests run inside the Workers runtime and drive the API with the official Resend SDK.

## How it's built

One Worker (`src/worker`) with four entry points: `fetch` (API, dashboard, tracking), `email` (inbound mail), `queue` (outbound sends, Cloudflare delivery events, webhook deliveries), and `scheduled` (daily retention cleanup). D1 holds metadata, R2 holds message content, Queues decouple sending and webhooks. The dashboard (`src/web`) is a React app served as static assets by the same Worker.

## License

Apache-2.0
