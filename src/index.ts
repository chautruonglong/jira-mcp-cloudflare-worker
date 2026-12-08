/**
 * jira-mcp-cloudflare-worker: self-hosted Jira MCP server on Cloudflare Workers.
 * Exposes Jira Cloud (REST API v3, Agile, Service Management, Forms) as MCP tools over Streamable HTTP,
 * calling Jira with your own Atlassian API token instead of the Atlassian-hosted Rovo MCP server.
 */
import { loadConfig, type Config, type Env } from "./env.js";
import { JiraClient } from "./jira/client.js";
import { McpServer, RpcError, SERVER_INFO, type JsonRpcResponse } from "./mcp/server.js";
import { availableTools } from "./tools/index.js";

export type { Env };

const MCP_PATH = "/mcp";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS, ...headers },
  });
}

function rpcError(code: number, message: string, status: number): Response {
  return json({ jsonrpc: "2.0", id: null, error: { code, message } }, status);
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function clientKey(request: Request, url: URL, config: Config): string | undefined {
  const auth = request.headers.get("Authorization");
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  const apiKey = request.headers.get("X-Api-Key");
  if (apiKey) return apiKey.trim();
  if (config.allowQueryKey) return url.searchParams.get("key")?.trim() || undefined;
  return undefined;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

    if (url.pathname === "/" || url.pathname === "/health") {
      const { missing } = loadConfig(env);
      return json({ name: SERVER_INFO.name, version: SERVER_INFO.version, mcpEndpoint: MCP_PATH, configured: missing.length === 0 });
    }

    if (url.pathname !== MCP_PATH && url.pathname !== `${MCP_PATH}/`) return json({ error: "Not found" }, 404);

    const { config, missing } = loadConfig(env);
    if (!config) return rpcError(RpcError.INTERNAL, `Server is not configured: ${missing.join(", ")}`, 500);

    const key = clientKey(request, url, config);
    if (!key || !timingSafeEqual(key, config.mcpAuthToken)) {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, 401, {
        "WWW-Authenticate": 'Bearer realm="jira-mcp-cloudflare-worker"',
      });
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

    const jira = new JiraClient({ baseUrl: config.jiraBaseUrl, email: config.jiraEmail, apiToken: config.jiraApiToken });
    const server = new McpServer(availableTools({ readOnly: config.readOnly, toolsets: config.toolsets }), () => ({ jira, baseUrl: config.jiraBaseUrl, readOnly: config.readOnly }));

    const sessionId = request.headers.get("Mcp-Session-Id") ?? crypto.randomUUID();
    const sessionHeader = { "Mcp-Session-Id": sessionId };

    if (Array.isArray(payload)) {
      if (!payload.length) return rpcError(RpcError.INVALID_REQUEST, "Empty batch", 400);
      const responses = (await Promise.all(payload.map((m) => server.handle(m)))).filter((r): r is JsonRpcResponse => r !== null);
      return responses.length ? json(responses, 200, sessionHeader) : new Response(null, { status: 202, headers: { ...CORS_HEADERS, ...sessionHeader } });
    }

    const response = await server.handle(payload);
    return response ? json(response, 200, sessionHeader) : new Response(null, { status: 202, headers: { ...CORS_HEADERS, ...sessionHeader } });
  },
} satisfies ExportedHandler<Env>;
