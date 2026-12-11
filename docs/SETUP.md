# Setup and deployment

CFMailOS runs as one Worker in your Cloudflare account. Use Workers Paid to send to customers who aren’t verified destination addresses. You’ll need a domain you control on Cloudflare and access to create the Worker, D1 database, R2 bucket, and queues. See [Cloudflare Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/) for the included volume and overage rates.

## 1. Create the Cloudflare resources

```bash
pnpm install
npx wrangler login
npx wrangler d1 create cfmailos-app
npx wrangler r2 bucket create cfmailos-app-storage
npx wrangler queues create cfmailos-app-outbound
npx wrangler queues create cfmailos-app-events
npx wrangler queues create cfmailos-app-webhooks
npx wrangler queues create cfmailos-app-dlq
```

Copy the `database_id` printed by `d1 create` into `wrangler.jsonc`, replacing the `00000000-…` placeholder.

The names above match `wrangler.jsonc`. If you change them, also change `WORKER_NAME` and `EVENTS_QUEUE_NAME`: Email Routing rules point at the Worker by name, and Cloudflare publishes delivery events into the events queue by name.

## 2. Choose hostnames

Use two hostnames on a zone in your account, for example:

- `mail.example.com` for the dashboard
- `api.mail.example.com` for the API that your apps call

In `wrangler.jsonc`, replace `"routes": []` with the two routes below and set the corresponding variables. Replace all example hostnames with names you control. These are the dashboard and API hostnames, not the domain you’ll send mail from.

```jsonc
"routes": [
  { "pattern": "mail.example.com", "custom_domain": true },
  { "pattern": "api.mail.example.com", "custom_domain": true }
],
// Inside "vars":
"APP_URL": "https://mail.example.com",
"API_URL": "https://api.mail.example.com",
```

`API_URL` is the value your apps use as `RESEND_BASE_URL`. It also appears in tracking links and attachment download links, so keep it stable.

External webhooks are off by default. In `vars.WEBHOOK_ALLOWED_HOSTS`, list the exact public HTTPS hostnames you control, separated by commas, before adding those webhooks in the dashboard. Do not list shared, customer-controlled, or private destinations. Existing deliveries are checked against the current allowlist before sending.

## 3. Create the Cloudflare API token

CFMailOS manages zones, DNS, Email Sending, Email Routing and event subscriptions through the Cloudflare API with one scoped API token. No Global API Key is needed.

In the Cloudflare dashboard: **Manage account → Account API tokens → Create token → Custom token**. Grant:

| Scope | Permission | Used for |
| --- | --- | --- |
| Zone | Zone: Edit | Finding zones; adding a zone when you connect a domain that isn't on Cloudflare yet (Read is enough if you never do that) |
| Zone | DNS: Edit | Writing DKIM, SPF, DMARC and MX records; checking for MX conflicts |
| Zone | Email Sending: Edit | Onboarding domains and subdomains for sending |
| Zone | Email Routing Rules: Edit | Routing received mail to the Worker |
| Zone | Zone Settings: Edit | Turning on Email Routing DNS |
| Account | Email Routing Addresses: Edit | Registering forwarding destinations |
| Account | Queues: Edit | Subscribing the events queue to Email Sending delivery events |

Limit the zone resources to the zones you'll send from. After deploying, **Settings → Cloudflare connection → Run check** confirms each permission works.

## 4. Set the secrets

```bash
openssl rand -base64 32 | npx wrangler secret put SETUP_TOKEN
openssl rand -base64 48 | npx wrangler secret put APP_SECRET
npx wrangler secret put CLOUDFLARE_ACCOUNT_ID
npx wrangler secret put CLOUDFLARE_API_TOKEN
```

- `SETUP_TOKEN` creates the first owner account and lets instance admins sign in when email sign-in isn't working. Keep a copy somewhere safe. Delete the secret to turn recovery sign-in off.
- `APP_SECRET` encrypts webhook signing secrets and signs tracking and download links. **Don't change it after going live**: stored webhook secrets become unreadable and older tracking links stop working.

## 5. Migrate and deploy

```bash
pnpm db:migrate:remote
pnpm run deploy
```

## 6. First sign-in

1. Open `APP_URL`. Create the owner account with the setup token and name the first project.
2. **Settings → Cloudflare connection → Run check.** Fix any failed permission on the token before continuing.
3. **Domains → Add domain.** Enter a domain or subdomain. CFMailOS writes the DNS records and reports each part (sending, delivery events, receiving). New zones show the nameservers to set at your registrar; click **Verify** once Cloudflare activates the zone.
4. **Settings → Sign-in and invitation emails.** Set a sender on a verified domain, such as `CFMailOS <login@send.example.com>`, then **Send test email**. From now on everyone signs in with emailed links.
5. **API keys → Create key**, and point your apps at `API_URL`.

For a startup’s first send, start with a dedicated sender such as `hello@send.example.com`. Keep Email Routing off unless you need to receive mail. This keeps the project apart from existing mailboxes and avoids replacing their MX records.

## Receiving mail

- **Root domains** (`example.com`) receive every address through a catch-all rule.
- **Subdomains** (`support.example.com`) receive only the addresses you list, because Cloudflare allows catch-all rules on the root domain only.
- Receiving uses Cloudflare Email Routing, which replaces the domain's MX records. If the domain already receives mail elsewhere (Google Workspace, Microsoft 365, …), CFMailOS stops and asks before replacing them. Use a subdomain to keep your existing mailbox untouched.

## Removing a domain

Deleting a domain removes the Cloudflare configuration CFMailOS created: the sending onboarding, DNS records, routing rules and the event subscription. Configuration that existed before you added the domain is left alone. The zone itself is never deleted.

## Running alongside the old CFMailOS

This version uses its own Worker (`cfmailos-app`), database, bucket, queues and hostnames, so it can run next to the previous deployment. Move a domain by deleting it from the old instance first; a domain can be onboarded by one instance at a time.
