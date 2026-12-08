export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";
export type QueryValue = string | number | boolean | null | undefined | Array<string | number>;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
}

export interface JiraClientOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
  fetch?: typeof fetch;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  userAgent?: string;
}

export class JiraApiError extends Error {
  readonly status: number;
  readonly errorMessages: string[];
  readonly errors: Record<string, string>;
  readonly body: unknown;

  constructor(status: number, statusText: string, body: unknown) {
    const { errorMessages, errors } = parseJiraError(body);
    const parts = [...errorMessages, ...Object.entries(errors).map(([k, v]) => `${k}: ${v}`)];
    const detail = parts.length ? parts.join("; ") : typeof body === "string" && body ? body.slice(0, 500) : statusText;
    super(`Jira API ${status}${statusText ? ` ${statusText}` : ""}: ${detail}${hintFor(status)}`);
    this.name = "JiraApiError";
    this.status = status;
    this.errorMessages = errorMessages;
    this.errors = errors;
    this.body = body;
  }
}

function parseJiraError(body: unknown): { errorMessages: string[]; errors: Record<string, string> } {
  if (!body || typeof body !== "object") return { errorMessages: [], errors: {} };
  const b = body as Record<string, unknown>;
  const errorMessages = Array.isArray(b.errorMessages) ? b.errorMessages.map(String) : [];
  const errors: Record<string, string> = {};
  if (b.errors && typeof b.errors === "object") {
    for (const [k, v] of Object.entries(b.errors as Record<string, unknown>)) errors[k] = String(v);
  }
  if (!errorMessages.length && typeof b.message === "string") errorMessages.push(b.message);
  return { errorMessages, errors };
}

function hintFor(status: number): string {
  switch (status) {
    case 401:
      return " (check JIRA_EMAIL / JIRA_API_TOKEN; the token may be expired or revoked)";
    case 403:
      return " (the token owner lacks permission for this operation)";
    case 404:
      return " (not found, or not visible to the token owner)";
    case 429:
      return " (rate limited by Jira; retry later)";
    default:
      return "";
  }
}

const RETRYABLE_STATUS = new Set([429, 503]);

export class JiraClient {
  readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly userAgent: string;

  constructor(opts: JiraClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.authHeader = "Basic " + base64(`${opts.email}:${opts.apiToken}`);
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = opts.maxRetries ?? 3;
    this.maxRetryDelayMs = opts.maxRetryDelayMs ?? 10_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.userAgent = opts.userAgent ?? "jira-mcp-worker/1.0";
  }

  get<T = unknown>(path: string, query?: RequestOptions["query"]) {
    return this.request<T>("GET", path, { query });
  }
  post<T = unknown>(path: string, body?: unknown, query?: RequestOptions["query"]) {
    return this.request<T>("POST", path, { body, query });
  }
  put<T = unknown>(path: string, body?: unknown, query?: RequestOptions["query"]) {
    return this.request<T>("PUT", path, { body, query });
  }
  delete<T = unknown>(path: string, query?: RequestOptions["query"]) {
    return this.request<T>("DELETE", path, { query });
  }

  buildUrl(path: string, query?: RequestOptions["query"]): string {
    if (!path.startsWith("/rest/")) throw new Error(`Jira path must start with /rest/ (got "${path}")`);
    if (path.includes("..") || /[\s#]/.test(path)) throw new Error(`Invalid Jira path "${path}"`);
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
    }
    return url.toString();
  }

  async request<T = unknown>(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, opts.query);
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      Accept: "application/json",
      "User-Agent": this.userAgent,
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }

    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, { method, headers, body });
      const retryable = RETRYABLE_STATUS.has(res.status) && (res.status === 429 || method === "GET");
      if (retryable && attempt < this.maxRetries) {
        await res.body?.cancel();
        await this.sleep(this.retryDelay(res, attempt));
        continue;
      }
      const data = await readBody(res);
      if (!res.ok) throw new JiraApiError(res.status, res.statusText, data);
      return data as T;
    }
  }

  private retryDelay(res: Response, attempt: number): number {
    const header = res.headers.get("Retry-After");
    let ms: number | undefined;
    if (header) {
      const secs = Number(header);
      if (Number.isFinite(secs)) ms = secs * 1000;
      else {
        const date = Date.parse(header);
        if (!Number.isNaN(date)) ms = date - Date.now();
      }
    }
    if (ms === undefined || ms < 0) ms = 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
    return Math.min(ms, this.maxRetryDelayMs);
  }
}

async function readBody(res: Response): Promise<unknown> {
  if (res.status === 204 || res.status === 205) return null;
  const text = await res.text();
  if (!text) return null;
  const type = res.headers.get("Content-Type") ?? "";
  if (type.includes("json") || /^[\[{]/.test(text.trim())) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function base64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function issuePath(issueKey: string, suffix = ""): string {
  return `/rest/api/3/issue/${encodeURIComponent(issueKey.trim())}${suffix}`;
}
