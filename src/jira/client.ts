export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";
export type QueryValue = string | number | boolean | null | undefined | Array<string | number>;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface BinaryResponse {
  bytes: Uint8Array;
  contentType: string;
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

export const FORMS_API_BASE = "https://api.atlassian.com/jira/forms/cloud";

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
  if (b.errors && typeof b.errors === "object" && !Array.isArray(b.errors)) {
    for (const [k, v] of Object.entries(b.errors as Record<string, unknown>)) errors[k] = String(v);
  }
  if (Array.isArray(b.errors)) {
    for (const e of b.errors as Array<Record<string, unknown>>) errorMessages.push(String(e.message ?? e.title ?? JSON.stringify(e)));
  }
  if (!errorMessages.length && typeof b.errorMessage === "string") errorMessages.push(b.errorMessage);
  if (!errorMessages.length && typeof b.message === "string") errorMessages.push(b.message);
  return { errorMessages, errors };
}

function hintFor(status: number): string {
  switch (status) {
    case 401:
      return " (check the Atlassian email and API token your MCP client sends; the token may be expired or revoked)";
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
  private readonly host: string;
  private readonly authHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly userAgent: string;
  private cloudIdPromise?: Promise<string>;

  constructor(opts: JiraClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.host = new URL(this.baseUrl).host;
    this.authHeader = "Basic " + base64(new TextEncoder().encode(`${opts.email}:${opts.apiToken}`));
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = opts.maxRetries ?? 3;
    this.maxRetryDelayMs = opts.maxRetryDelayMs ?? 10_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.userAgent = opts.userAgent ?? "jira-mcp-cloudflare-worker/2.0";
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

  /** Build a URL on the Jira site. Only /rest/... paths are allowed. */
  buildUrl(path: string, query?: RequestOptions["query"]): string {
    if (!path.startsWith("/rest/")) throw new Error(`Jira path must start with /rest/ (got "${path}")`);
    if (path.includes("..") || /[\s#?]/.test(path)) throw new Error(`Invalid Jira path "${path}"`);
    return withQuery(new URL(this.baseUrl + path), query);
  }

  /** JSON request against the Jira site (REST v3, Agile, Service Management, dev-status). */
  async request<T = unknown>(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, opts.query);
    const headers: Record<string, string> = { ...opts.headers };
    if (path.startsWith("/rest/servicedeskapi/")) headers["X-ExperimentalApi"] = "opt-in";
    const res = await this.send(method, url, opts.body, headers);
    return (await readBody(res)) as T;
  }

  /** Download binary content (e.g. an attachment) from the Jira site. */
  async requestBinary(path: string, query?: RequestOptions["query"], maxBytes = 10 * 1024 * 1024): Promise<BinaryResponse> {
    const res = await this.send("GET", this.buildUrl(path, query), undefined, { Accept: "*/*" });
    const declared = Number(res.headers.get("Content-Length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel();
      throw new Error(`File is ${declared} bytes, larger than the ${maxBytes}-byte limit`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error(`File is ${bytes.byteLength} bytes, larger than the ${maxBytes}-byte limit`);
    return { bytes, contentType: res.headers.get("Content-Type") ?? "application/octet-stream" };
  }

  /** multipart/form-data upload (attachments). Jira requires X-Atlassian-Token: no-check. */
  async upload<T = unknown>(path: string, files: Array<{ filename: string; contentType: string; bytes: Uint8Array }>): Promise<T> {
    const form = new FormData();
    for (const f of files) form.append("file", new Blob([f.bytes], { type: f.contentType }), f.filename);
    const res = await this.send("POST", this.buildUrl(path), form, { "X-Atlassian-Token": "no-check" });
    return (await readBody(res)) as T;
  }

  /** Cloud ID of the site, from the public /_edge/tenant_info endpoint. */
  cloudId(): Promise<string> {
    this.cloudIdPromise ??= (async () => {
      const res = await this.fetchImpl(`${this.baseUrl}/_edge/tenant_info`, { headers: { Accept: "application/json" } });
      const data = (await readBody(res)) as { cloudId?: string } | null;
      if (!res.ok || !data?.cloudId) throw new Error(`Could not resolve the cloud ID of ${this.host}`);
      return data.cloudId;
    })().catch((e) => {
      this.cloudIdPromise = undefined;
      throw e;
    });
    return this.cloudIdPromise;
  }

  /** JSON request against the Jira Forms REST API on api.atlassian.com. */
  async forms<T = unknown>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    if (!path.startsWith("/") || path.includes("..") || /[\s#?]/.test(path)) throw new Error(`Invalid Forms API path "${path}"`);
    const url = `${FORMS_API_BASE}/${await this.cloudId()}${path}`;
    const res = await this.send(method, url, body, {});
    return (await readBody(res)) as T;
  }

  private async send(method: HttpMethod, url: string, body: unknown, extraHeaders: Record<string, string>): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      Accept: "application/json",
      "User-Agent": this.userAgent,
      ...extraHeaders,
    };
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, { method, headers, body: payload, redirect: "follow" });
      const retryable = RETRYABLE_STATUS.has(res.status) && (res.status === 429 || method === "GET");
      if (retryable && attempt < this.maxRetries) {
        await res.body?.cancel();
        await this.sleep(this.retryDelay(res, attempt));
        continue;
      }
      if (!res.ok) throw new JiraApiError(res.status, res.statusText, await readBody(res));
      return res;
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

function withQuery(url: URL, query?: RequestOptions["query"]): string {
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  return url.toString();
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

export function base64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}

export function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function issuePath(issueKey: string, suffix = ""): string {
  return `/rest/api/3/issue/${encodeURIComponent(issueKey.trim())}${suffix}`;
}
