import { Link } from "react-router";
import { useSession } from "../app";
import { CopyValue, PageHead, Panel } from "../ui";

export function DocsPage() {
  const { me } = useSession();
  const base = me.apiUrl.replace(/\/$/, "");

  return (
    <div className="page docs">
      <PageHead title="Send your first email" description="Use the Resend SDK you already have. Point it at your CFMailOS instance and use a project API key." />

      <Panel title="1. Point the Resend SDK at CFMailOS">
        <h3>API base URL</h3>
        <CopyValue value={base} />
        <h3>Environment variables</h3>
        <p>Create a <Link to="/api-keys">sending-only API key</Link>. Keep it on your server, never in browser code.</p>
        <pre className="code">{`RESEND_API_KEY=re_your_cfmailos_key
RESEND_BASE_URL=${base}`}</pre>
        <h3>Initialize the Node.js SDK</h3>
        <pre className="code">{`import { Resend } from "resend";

const resend = new Resend(process.env.RESEND_API_KEY, {
  baseUrl: process.env.RESEND_BASE_URL,
});`}</pre>
      </Panel>

      <Panel title="2. Send an email">
        <p>Use a <Link to="/domains">verified sending domain</Link> for <code>from</code> and an inbox you control for your first test. The API returns a message ID when queued. Check <Link to="/emails">Emails</Link> for delivery status.</p>
        <pre className="code">{`const { data, error } = await resend.emails.send({
  from: "Acme <hello@send.example.com>",
  to: ["your-inbox@example.com"],
  subject: "Your receipt",
  html: "<p>Thanks for your order.</p>",
  tags: [{ name: "category", value: "receipt" }],
}, { idempotencyKey: "order-1234" });`}</pre>
        <h3>With curl</h3>
        <pre className="code">{`curl -X POST ${base}/emails \\
  -H "Authorization: Bearer $RESEND_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"from":"hello@send.example.com","to":"customer@example.com","subject":"Hi","text":"Hello"}'`}</pre>
      </Panel>

      <Panel title="3. Verify webhooks">
        <p>First configure the webhook hostname allowlist. Requests use the endpoint’s signing secret and the same signature format as Resend.</p>
        <pre className="code">{`const event = resend.webhooks.verify({
  payload: rawBody,               // the raw request body string
  headers: {
    id: req.headers["svix-id"],
    timestamp: req.headers["svix-timestamp"],
    signature: req.headers["svix-signature"],
  },
  webhookSecret: process.env.CFMAILOS_WEBHOOK_SECRET,
});`}</pre>
      </Panel>

      <Panel title="4. Read received email">
        <p>Each message arriving on a receiving domain triggers an <code>email.received</code> webhook with its ID. Fetch the full message with the SDK.</p>
        <pre className="code">{`const { data: email } = await resend.emails.receiving.get(event.data.email_id);
console.log(email.subject, email.text);

const { data: files } = await resend.emails.receiving.attachments.list({
  emailId: email.id,
});`}</pre>
      </Panel>

      <Panel title="What's supported">
        <dl className="kv">
          <dt>Emails</dt><dd>Send, batch send (strict and permissive), list, retrieve. Attachments, inline images, tags, custom headers, idempotency keys.</dd>
          <dt>Receiving</dt><dd>List and retrieve received email and attachments; raw message download.</dd>
          <dt>Domains</dt><dd>Create, list, retrieve, update tracking, verify, delete. DNS records are written to Cloudflare automatically.</dd>
          <dt>API keys</dt><dd>Create, list, delete. Full access or sending only, optionally limited to one domain.</dd>
          <dt>Webhooks</dt><dd>Create, list, retrieve, update, delete, rotate secret.</dd>
          <dt>Suppressions</dt><dd>List, retrieve, add, remove.</dd>
          <dt>Not available</dt><dd>Scheduled sends, templates, contacts, audiences, broadcasts and receiving forward. These return a "not supported" error.</dd>
        </dl>
      </Panel>
    </div>
  );
}
