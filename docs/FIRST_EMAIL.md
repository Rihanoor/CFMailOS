# Send and verify your first email

Start with a deployed instance and an owner account. If you haven't deployed yet, follow the [Cloudflare setup guide](SETUP.md).

## 1. Connect a sending domain

In **Domains → Add domain**, enter a subdomain you control, such as `send.example.com`. Choose **Send only** unless you also need inbound mail. Start with a dedicated subdomain to avoid changing a domain that already handles company mail.

![Cloudflare sending domain setup in the CFMailOS dashboard](screenshots/connect-domain.png)

Open the domain and check that **Sending** is verified. If it isn't, review the DNS records and any Cloudflare status shown there. Delivery events have their own status; verify that too if you want Cloudflare delivery updates in CFMailOS.

## 2. Send a test from the dashboard

Open **Emails → Send email**. Enter a display name if you want one, then enter the part before `@` in **From username** (for example, `hello`). Choose the verified **Sending domain**. Send a short message to an inbox you control, using **Plain text** for the simplest test.

![Send email form with a verified sending domain and Plain text selected](screenshots/send-email.png)

**Queued** means CFMailOS accepted the request, not that it arrived. Open the message in **Emails** to follow its status, then check your inbox (and spam folder). If it stays queued, check the Worker's outbound queue. If it shows **Sent** and you don't see a delivery update, check the domain's **Delivery events** status and inspect Cloudflare Email Sending. If it fails or bounces, open the message details before retrying.

## 3. Connect your SaaS app

Go to **API keys → Create key**, choose **Sending only**, and scope it to your sending domain if this app uses only one. Copy it into your server's secret store when it is shown. Open **Quickstart** for your instance's API base URL and SDK examples.

![Quickstart showing the API base URL and Node.js Resend SDK example](screenshots/first-send-quickstart.png)

Repeat the test from your app before switching live traffic. If you're moving from Resend, check the [compatibility table](MIGRATE_FROM_RESEND.md#compatibility), especially for webhooks and unsupported features.