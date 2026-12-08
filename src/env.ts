import type { Toolset } from "./tools/define.js";
import { parseToolsets } from "./tools/index.js";

/** Worker settings. None of them are secrets: Jira credentials come from each client request. */
export interface Env {
  /** Fallback Jira site when the MCP URL has no /mcp/<site> segment, e.g. https://your-company.atlassian.net */
  JIRA_BASE_URL?: string;
  READ_ONLY?: string;
  TOOLSETS?: string;
  /** Comma-separated emails or @domains allowed to use this server, e.g. "me@acme.com,@acme.com". Empty = anyone. */
  ALLOWED_EMAILS?: string;
  /** Comma-separated Jira site names allowed in /mcp/<site>, e.g. "acme,acme-sandbox". Empty = any *.atlassian.net site. */
  ALLOWED_SITES?: string;
}

export interface Settings {
  defaultBaseUrl?: string;
  readOnly: boolean;
  toolsets: Set<Toolset>;
  allowedEmails: string[];
  allowedSites: string[];
}

export interface Credentials {
  email: string;
  apiToken: string;
}

const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test((v ?? "").trim());

/** Jira Cloud site names: lowercase letters, digits and hyphens (the part before .atlassian.net). */
export const SITE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function loadSettings(env: Env): Settings {
  const raw = (env.JIRA_BASE_URL ?? "").trim().replace(/\/+$/, "");
  let defaultBaseUrl: string | undefined;
  if (raw && !raw.includes("your-site")) {
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(raw)) throw new Error("JIRA_BASE_URL must look like https://<site>.atlassian.net");
    defaultBaseUrl = raw.toLowerCase();
  }
  return {
    defaultBaseUrl,
    readOnly: truthy(env.READ_ONLY),
    toolsets: parseToolsets(env.TOOLSETS),
    allowedEmails: list(env.ALLOWED_EMAILS),
    allowedSites: list(env.ALLOWED_SITES).map((x) => x.replace(/^https?:\/\//, "").replace(/\.atlassian\.net\/?$/, "")),
  };
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(/[,\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

/** Is this account allowed? Entries are full emails or "@domain" suffixes; an empty list allows everyone. */
export function emailAllowed(email: string, settings: Settings): boolean {
  if (!settings.allowedEmails.length) return true;
  const e = email.trim().toLowerCase();
  return settings.allowedEmails.some((a) => (a.startsWith("@") ? e.endsWith(a) : e === a));
}

/** Is this Jira site allowed? Compares the site name (the part before .atlassian.net); an empty list allows any site. */
export function siteAllowed(baseUrl: string, settings: Settings): boolean {
  if (!settings.allowedSites.length) return true;
  const host = new URL(baseUrl).host.toLowerCase();
  return settings.allowedSites.some((s) => host === `${s}.atlassian.net` || host === s);
}

/** Jira site from the request path (/mcp/<site>), else the JIRA_BASE_URL fallback. */
export function resolveBaseUrl(site: string | undefined, settings: Settings): string | undefined {
  if (site) {
    const s = site.toLowerCase().replace(/\.atlassian\.net$/, "");
    if (!SITE_RE.test(s)) throw new Error(`Invalid Jira site "${site}"; use the name before .atlassian.net, e.g. /mcp/your-company`);
    return `https://${s}.atlassian.net`;
  }
  return settings.defaultBaseUrl;
}

function decodeBase64(value: string): string | undefined {
  try {
    const bin = atob(value.trim());
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

function parsePair(pair: string | undefined): Credentials | undefined {
  if (!pair) return undefined;
  const i = pair.indexOf(":");
  if (i <= 0 || i === pair.length - 1) return undefined;
  const email = pair.slice(0, i).trim();
  const apiToken = pair.slice(i + 1).trim();
  return email.includes("@") && apiToken ? { email, apiToken } : undefined;
}

/**
 * Atlassian credentials sent by the MCP client, the same format Atlassian's own MCP server takes for API tokens:
 *   Authorization: Basic base64(email:api_token)
 * Also accepted: "Bearer base64(email:api_token)" and an X-Api-Key header holding base64(email:api_token).
 */
export function extractCredentials(request: Request): Credentials | undefined {
  const auth = request.headers.get("Authorization")?.trim();
  if (auth) {
    const m = /^(basic|bearer)\s+(.+)$/i.exec(auth);
    if (m) return parsePair(decodeBase64(m[2]!)) ?? parsePair(m[2]!);
  }
  const apiKey = request.headers.get("X-Api-Key")?.trim();
  if (apiKey) return parsePair(decodeBase64(apiKey)) ?? parsePair(apiKey);
  return undefined;
}
