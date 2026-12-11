import { AppError } from "../lib/errors";

/**
 * Minimal Cloudflare v4 API client authenticated with a scoped API token.
 * The Global API Key is never used.
 */

export class CloudflareError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly codes: number[],
    public readonly path: string,
  ) {
    super(message);
  }
  public hasCode(...codes: number[]): boolean {
    return this.codes.some((code) => codes.includes(code));
  }
}

interface Envelope<T> {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
  result_info?: { page?: number; total_pages?: number; per_page?: number; count?: number; total_count?: number; cursor?: string };
}

export type Fetcher = typeof fetch;

export class CloudflareApi {
  public constructor(
    public readonly accountId: string,
    private readonly token: string,
    private readonly fetcher: Fetcher = (input, init) => fetch(input, init),
  ) {}

  public account(path: string): string {
    return `/accounts/${this.accountId}${path}`;
  }

  public get<T>(path: string): Promise<T> { return this.request<T>("GET", path); }
  public post<T>(path: string, body?: unknown): Promise<T> { return this.request<T>("POST", path, body ?? {}); }
  public put<T>(path: string, body: unknown): Promise<T> { return this.request<T>("PUT", path, body); }
  public patch<T>(path: string, body: unknown): Promise<T> { return this.request<T>("PATCH", path, body); }
  public delete<T = unknown>(path: string): Promise<T> { return this.request<T>("DELETE", path); }
  public deleteWithBody<T = unknown>(path: string, body: unknown): Promise<T> { return this.request<T>("DELETE", path, body); }

  /** Follows page-based pagination until every item is collected (bounded to 50 pages). */
  public async list<T>(path: string, perPage = 50): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const envelope = await this.envelope<T[] | null>("GET", `${path}${separator}page=${page}&per_page=${perPage}`);
      const result = envelope.result ?? [];
      items.push(...result);
      const info = envelope.result_info;
      if (!info?.total_pages || page >= info.total_pages || result.length === 0) break;
    }
    return items;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.envelope<T>(method, path, body)).result;
  }

  private async envelope<T>(method: string, path: string, body?: unknown): Promise<Envelope<T>> {
    const response = await this.fetcher(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => null)) as Envelope<T> | null;
    if (!response.ok || !payload || payload.success === false) {
      const errors = payload?.errors ?? [];
      const detail = errors.map((e) => e.message).filter(Boolean).join("; ");
      throw new CloudflareError(describe(response.status, detail), response.status, errors.map((e) => e.code), path);
    }
    return payload;
  }
}

function describe(status: number, detail: string): string {
  const suffix = detail ? ` (${detail})` : "";
  if (status === 401) return `Cloudflare rejected the API token${suffix}. Check CLOUDFLARE_API_TOKEN.`;
  if (status === 403) return `The Cloudflare API token is missing a permission for this action${suffix}.`;
  if (status === 404) return `Cloudflare could not find the requested resource${suffix}.`;
  if (status === 429) return `Cloudflare rate limited the request${suffix}. Try again in a minute.`;
  return `Cloudflare API error ${status}${suffix}.`;
}

export function cloudflareFromEnv(env: Env, fetcher?: Fetcher): CloudflareApi {
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
    throw new AppError(424, "cloudflare_not_configured", "Cloudflare is not connected. Set the CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN secrets.");
  }
  return new CloudflareApi(env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_API_TOKEN, fetcher);
}
