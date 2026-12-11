import { signValue, verifySignedValue } from "../lib/crypto";

/**
 * Time-limited download links for stored objects (received attachments and raw
 * messages). The URL carries the R2 key, an expiry and an HMAC over both.
 */

const DEFAULT_TTL_SECONDS = 3600;

export async function signedDownloadUrl(env: Env, key: string, filename: string, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<{ url: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  const exp = Math.floor(expiresAt.getTime() / 1000);
  const payload = `${key}|${exp}|${filename}`;
  const sig = await signValue(env.APP_SECRET, "download", payload, 32);
  const params = new URLSearchParams({ key, exp: String(exp), name: filename, sig });
  return { url: `${env.API_URL.replace(/\/$/, "")}/files?${params}`, expiresAt };
}

export async function serveSignedDownload(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const key = url.searchParams.get("key") ?? "";
  const exp = Number(url.searchParams.get("exp") ?? 0);
  const name = url.searchParams.get("name") ?? "download";
  const sig = url.searchParams.get("sig") ?? "";
  if (!key || !exp || !sig || exp * 1000 < Date.now() || !(await verifySignedValue(env.APP_SECRET, "download", `${key}|${exp}|${name}`, sig))) {
    return new Response("This download link is invalid or has expired.", { status: 403 });
  }
  const object = await env.STORAGE.get(key);
  if (!object) return new Response("Not found", { status: 404 });
  return new Response(object.body, {
    headers: {
      "content-type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "content-disposition": contentDisposition("attachment", name),
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

export function contentDisposition(type: "attachment" | "inline", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
