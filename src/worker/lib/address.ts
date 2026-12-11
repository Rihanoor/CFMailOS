export interface Address {
  email: string;
  name?: string;
}

// Practical address check: local@domain.tld with no whitespace or angle brackets.
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

export function isEmail(value: string): boolean {
  return value.length <= 320 && EMAIL_RE.test(value);
}

/** Parses `Name <user@example.com>`, `"Name, Inc" <user@example.com>` or `user@example.com`. */
export function parseAddress(input: string): Address | null {
  const value = input.trim();
  const angle = /^(.*?)\s*<([^<>]+)>$/.exec(value);
  if (angle) {
    const email = angle[2]!.trim();
    let name = angle[1]!.trim();
    if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) name = name.slice(1, -1).replace(/\\(.)/g, "$1");
    if (!isEmail(email)) return null;
    return name ? { email, name } : { email };
  }
  return isEmail(value) ? { email: value } : null;
}

export function formatAddress(address: Address): string {
  if (!address.name) return address.email;
  const needsQuotes = /[",;:<>@()[\]\\]/.test(address.name);
  const name = needsQuotes ? `"${address.name.replace(/(["\\])/g, "\\$1")}"` : address.name;
  return `${name} <${address.email}>`;
}

export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

export function localPartOf(email: string): string {
  return email.slice(0, email.lastIndexOf("@")).toLowerCase();
}

// RFC 1123 hostname with at least two labels.
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeDomainName(input: string): string | null {
  const value = input.trim().toLowerCase().replace(/\.$/, "");
  return HOSTNAME_RE.test(value) ? value : null;
}
