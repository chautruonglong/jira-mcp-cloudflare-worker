/**
 * jira-mcp-cloudflare-worker: self-hosted Jira MCP server on Cloudflare Workers.
 *
 * Exposes Jira Cloud (REST API v3, Agile, Service Management, Forms) as MCP tools over Streamable HTTP.
 * The Worker stores no credentials: every MCP client sends its own Atlassian email + API token
 * (Authorization: Basic base64(email:api_token)) and the Worker calls Jira with exactly those.
 * The Jira site comes from the URL (/mcp/<site> -> https://<site>.atlassian.net) or the JIRA_BASE_URL variable.
 */
import { emailAllowed, extractCredentials, loadSettings, resolveBaseUrl, siteAllowed, type Env } from "./env.js";
import { JiraApiError, JiraClient } from "./jira/client.js";
import { McpServer, RpcError, type JsonRpcResponse } from "./mcp/server.js";
import { availableTools } from "./tools/index.js";

export type { Env };

const MCP_PATH_RE = /^\/mcp(?:\/([^/]+))?\/?$/;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

const AUTH_CHALLENGE = { "WWW-Authenticate": 'Basic realm="Atlassian email and API token", charset="UTF-8"' };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS, ...headers },
  });
}

function rpcError(code: number, message: string, status: number, headers: Record<string, string> = {}): Response {
  return json({ jsonrpc: "2.0", id: null, error: { code, message } }, status, headers);
}

const isInitialize = (payload: unknown) =>
  (Array.isArray(payload) ? payload : [payload]).some((m) => m && typeof m === "object" && (m as { method?: unknown }).method === "initialize");

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (url.pathname === "/" || url.pathname === "/health") return json({ status: "ok" });

    const match = MCP_PATH_RE.exec(url.pathname);
    if (!match) return json({ error: "Not found" }, 404);

    const credentials = extractCredentials(request);
    if (!credentials) {
      return rpcError(-32001, "Missing Atlassian credentials: send Authorization: Basic base64(email:api_token)", 401, AUTH_CHALLENGE);
    }

    let baseUrl: string | undefined;
    let settings;
    try {
      settings = loadSettings(env);
      baseUrl = resolveBaseUrl(match[1] ? decodeURIComponent(match[1]) : undefined, settings);
    } catch (e) {
      return rpcError(RpcError.INVALID_REQUEST, e instanceof Error ? e.message : String(e), 400);
    }
    if (!baseUrl) return rpcError(RpcError.INVALID_REQUEST, "No Jira site: use /mcp/<site> (for <site>.atlassian.net) or set JIRA_BASE_URL", 400);
    if (!siteAllowed(baseUrl, settings) || !emailAllowed(credentials.email, settings)) {
      return rpcError(-32001, "This server is not open to this Jira site or account", 403);
    }

    if (request.method === "GET") return rpcError(RpcError.INVALID_REQUEST, "This server does not offer an SSE stream; use POST", 405);
    if (request.method === "DELETE") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== "POST") return rpcError(RpcError.INVALID_REQUEST, "Method not allowed", 405);

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return rpcError(RpcError.PARSE, "Parse error: body must be JSON", 400);
    }

    const jira = new JiraClient({ baseUrl, email: credentials.email, apiToken: credentials.apiToken });

    if (isInitialize(payload)) {
      try {
        await jira.get("/rest/api/3/myself");
      } catch (e) {
        if (e instanceof JiraApiError && (e.status === 401 || e.status === 403)) {
          return rpcError(-32001, `Jira rejected these credentials for ${baseUrl} (${e.status})`, 401, AUTH_CHALLENGE);
        }
      }
    }

    const server = new McpServer(availableTools({ readOnly: settings.readOnly, toolsets: settings.toolsets }), () => ({
      jira,
      baseUrl: baseUrl!,
      readOnly: settings.readOnly,
    }));

    const sessionHeader = { "Mcp-Session-Id": request.headers.get("Mcp-Session-Id") ?? crypto.randomUUID() };
    const accepted = () => new Response(null, { status: 202, headers: { ...CORS_HEADERS, ...sessionHeader } });

    if (Array.isArray(payload)) {
      if (!payload.length) return rpcError(RpcError.INVALID_REQUEST, "Empty batch", 400);
      const responses = (await Promise.all(payload.map((m) => server.handle(m)))).filter((r): r is JsonRpcResponse => r !== null);
      return responses.length ? json(responses, 200, sessionHeader) : accepted();
    }

    const response = await server.handle(payload);
    return response ? json(response, 200, sessionHeader) : accepted();
  },
} satisfies ExportedHandler<Env>;
