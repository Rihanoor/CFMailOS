# Security policy

For a suspected vulnerability, use GitHub’s **Security → Report a vulnerability** on the public repository if private reporting is available. Otherwise request a private contact channel from the maintainers without disclosing technical details in a public issue.

Do not attach real email bodies, recipient lists, credentials, Cloudflare account details, or customer data to a report. Use a local instance and synthetic data to demonstrate the affected behavior.

CFMailOS processes email content in your Cloudflare account. Use unique deployment secrets, a scoped Cloudflare API token, sending-only API keys for applications that only send, and a retention period appropriate for the data you process. Treat the dashboard and the configured webhook receivers as trusted infrastructure.