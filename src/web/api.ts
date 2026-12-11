/** Thin client for the dashboard API (/app-api). */

const PROJECT_KEY = "cfmailos:project";

export class ApiError extends Error {
  public constructor(public readonly status: number, public override readonly name: string, message: string, public readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export function getProjectId(): string | null {
  return localStorage.getItem(PROJECT_KEY);
}

export function setProjectId(id: string | null): void {
  if (id) localStorage.setItem(PROJECT_KEY, id);
  else localStorage.removeItem(PROJECT_KEY);
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { "x-cfmailos": "1" };
  const projectId = getProjectId();
  if (projectId) headers["x-project-id"] = projectId;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`/app-api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: "same-origin",
  });
  const payload = (await response.json().catch(() => null)) as { error?: { name: string; message: string; details?: Record<string, unknown> } } | null;
  if (!response.ok) {
    const error = payload?.error;
    throw new ApiError(response.status, error?.name ?? "error", error?.message ?? `Request failed (${response.status})`, error?.details);
  }
  return payload as T;
}

/** URL for iframes and downloads, which cannot send headers. */
export function projectUrl(path: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ project: getProjectId() ?? "", ...extra });
  return `/app-api${path}?${params}`;
}

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

export type Role = "owner" | "admin" | "developer";

export interface Me {
  user: { id: string; email: string; name: string | null; isAdmin: boolean };
  projects: { id: string; name: string; role: Role; retentionDays: number }[];
  apiUrl: string;
}

export interface AuthState {
  setupRequired: boolean;
  emailSignIn: boolean;
  devMode: boolean;
  setupTokenConfigured: boolean;
}

export interface DomainRecord {
  record: string;
  name: string;
  type: string;
  value: string;
  ttl: string;
  status: string;
  priority?: number;
}

export interface Domain {
  id: string;
  name: string;
  status: string;
  zoneName: string | null;
  zoneStatus: string | null;
  nameservers: string[];
  isApex: boolean;
  sending: { enabled: boolean; status: string; origin: string | null };
  events: { status: string };
  receiving: { enabled: boolean; status: string; addresses: string[] };
  openTracking: boolean;
  clickTracking: boolean;
  records: DomainRecord[];
  lastError: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
}

export interface EmailSummary {
  id: string;
  from: string;
  to: string[];
  subject: string;
  lastEvent: string;
  source: string;
  createdAt: string;
}

export interface EmailDetail extends EmailSummary {
  cc: string[];
  bcc: string[];
  replyTo: string[];
  tags: { name: string; value: string }[];
  hasHtml: boolean;
  text: string | null;
  attachments: { filename: string; contentType: string; size: number }[];
  contentAvailable: boolean;
  providerMessageId: string | null;
  openTracking: boolean;
  clickTracking: boolean;
  error: { code: string; message: string | null } | null;
  apiKeyName: string | null;
  sentAt: string | null;
  events: { id: string; type: string; recipient: string | null; data: Record<string, unknown>; occurredAt: string }[];
}

export interface Page<T> {
  data: T[];
  hasMore: boolean;
}
