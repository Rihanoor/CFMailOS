import { signValue } from "./crypto";

/**
 * Open tracking appends a 1x1 pixel; click tracking rewrites http(s) links to
 * /t/c/:emailId/:position/:signature. The original URL is stored server side,
 * so tracked links can never be used as an open redirect.
 */

const ANCHOR_HREF = /(<a\b[^>]*?\bhref\s*=\s*)(["'])(.*?)\2/gis;

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export async function rewriteLinks(html: string, emailId: string, baseUrl: string, secret: string): Promise<{ html: string; links: string[] }> {
  const links: string[] = [];
  const matches = [...html.matchAll(ANCHOR_HREF)];
  if (!matches.length) return { html, links };
  let output = "";
  let cursor = 0;
  for (const match of matches) {
    const [whole, prefix, quote, rawHref] = match as unknown as [string, string, string, string];
    const href = decodeHtmlEntities(rawHref.trim());
    const start = match.index ?? 0;
    output += html.slice(cursor, start);
    cursor = start + whole.length;
    if (!/^https?:\/\//i.test(href) || /\bdata-cfm-notrack\b/i.test(prefix)) {
      output += whole;
      continue;
    }
    const position = links.length;
    links.push(href);
    const signature = await signValue(secret, "click", `${emailId}:${position}`);
    output += `${prefix}${quote}${baseUrl}/t/c/${emailId}/${position}/${signature}${quote}`;
  }
  output += html.slice(cursor);
  return { html: output, links };
}

export async function addOpenPixel(html: string, emailId: string, baseUrl: string, secret: string): Promise<string> {
  const signature = await signValue(secret, "open", emailId);
  const pixel = `<img src="${baseUrl}/t/o/${emailId}/${signature}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;margin:0;padding:0" />`;
  const closing = html.search(/<\/body\s*>/i);
  return closing === -1 ? `${html}${pixel}` : `${html.slice(0, closing)}${pixel}${html.slice(closing)}`;
}

/** 43-byte transparent GIF. */
export const TRANSPARENT_GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (c) => c.charCodeAt(0));
