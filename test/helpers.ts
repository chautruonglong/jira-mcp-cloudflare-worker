import { afterEach, beforeEach, vi } from "vitest";
import worker, { type Env } from "../src/index.js";

export const env: Env = {
  JIRA_BASE_URL: "https://acme.atlassian.net",
  JIRA_EMAIL: "me@acme.com",
  JIRA_API_TOKEN: "tok",
  MCP_AUTH_TOKEN: "secret",
  READ_ONLY: "false",
  ALLOW_QUERY_KEY: "false",
  TOOLSETS: "all",
};

export interface Call {
  method: string;
  url: URL;
  body: unknown;
  headers: Record<string, string>;
}

type Route = (url: URL, init: RequestInit) => Response | undefined;

export const mock = { routes: [] as Route[], calls: [] as Call[] };

export function installFetchMock() {
  beforeEach(() => {
    mock.routes = [];
    mock.calls = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const raw = init.body;
      const body = raw instanceof FormData ? raw : typeof raw === "string" ? JSON.parse(raw) : undefined;
      mock.calls.push({ method: init.method ?? "GET", url, body, headers: (init.headers ?? {}) as Record<string, string> });
      for (const r of mock.routes) {
        const res = r(url, init);
        if (res) return res;
      }
      return Response.json({ errorMessages: [`no mock for ${init.method ?? "GET"} ${url.host}${url.pathname}`] }, { status: 404 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
}

export const route =
  (method: string, path: string, body: unknown, status = 200, headers: Record<string, string> = {}): Route =>
  (url, init) => {
    if ((init.method ?? "GET") !== method || (url.pathname !== path && url.host + url.pathname !== path)) return undefined;
    if (body === null) return new Response(null, { status: 204 });
    if (body instanceof Uint8Array) return new Response(body, { status, headers });
    return Response.json(body, { status, headers });
  };

export async function rpc(body: unknown, opts: { env?: Partial<Env> } = {}) {
  const res = await worker.fetch(
    new Request("https://w.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
      body: JSON.stringify(body),
    }),
    { ...env, ...opts.env },
  );
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}

export async function callTool(name: string, args: unknown, opts?: { env?: Partial<Env> }) {
  const { body } = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, opts);
  if (body.error) throw new Error(`RPC error: ${body.error.message}`);
  const result = body.result;
  return {
    isError: result.isError as boolean,
    content: result.content as any[],
    text: result.content[0]?.text as string,
    json: () => JSON.parse(result.content[0].text),
  };
}
