import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index.js";

const env: Env = {
  JIRA_BASE_URL: "https://acme.atlassian.net",
  READ_ONLY: "false",
};

const BASIC = "Basic " + btoa("me@acme.com:tok");

type Route = (url: URL, init: RequestInit) => Response | undefined;
let routes: Route[] = [];
const calls: Array<{ method: string; url: URL; body: unknown; headers: Record<string, string> }> = [];

beforeEach(() => {
  routes = [];
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({
      method: init.method ?? "GET",
      url,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    for (const r of routes) {
      const res = r(url, init);
      if (res) return res;
    }
    return Response.json({ errorMessages: [`no mock for ${init.method} ${url.pathname}`] }, { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const route = (method: string, path: string, body: unknown, status = 200): Route => (url, init) =>
  (init.method ?? "GET") === method && url.pathname === path
    ? body === null
      ? new Response(null, { status: 204 })
      : Response.json(body, { status })
    : undefined;

async function rpc(body: unknown, opts: { auth?: string | null; env?: Partial<Env>; path?: string; headers?: Record<string, string> } = {}) {
  const auth = opts.auth === undefined ? BASIC : opts.auth;
  const res = await worker.fetch(
    new Request(`https://w.example${opts.path ?? "/mcp"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}), ...opts.headers },
      body: JSON.stringify(body),
    }),
    { ...env, ...opts.env },
  );
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}

async function callTool(name: string, args: unknown, opts?: Parameters<typeof rpc>[1]) {
  const { body } = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, opts);
  const result = body.result;
  return { isError: result.isError as boolean, text: result.content[0].text as string, json: () => JSON.parse(result.content[0].text) };
}

const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

describe("transport and auth", () => {
  it("serves nothing outside the MCP path", async () => {
    for (const path of ["/", "/health"]) {
      expect((await worker.fetch(new Request("https://w.example" + path), env)).status).toBe(404);
    }
  });

  it("requires Atlassian credentials", async () => {
    const missing = await rpc(ping, { auth: null });
    expect(missing.status).toBe(401);
    expect(missing.body.error.message).toContain("Basic base64(email:api_token)");
    expect((await rpc(ping, { auth: "Bearer not-a-credential" })).status).toBe(401);
    expect((await rpc(ping, { auth: "Basic " + btoa("no-at-sign:tok") })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("accepts Basic, Bearer and X-Api-Key forms and forwards them to Jira", async () => {
    routes.push(route("GET", "/rest/api/3/myself", { accountId: "a1", displayName: "Me" }));
    expect((await rpc(ping)).status).toBe(200);
    expect((await rpc(ping, { auth: "Bearer " + btoa("me@acme.com:tok") })).status).toBe(200);
    expect((await rpc(ping, { auth: null, headers: { "X-Api-Key": btoa("me@acme.com:tok") } })).status).toBe(200);
    await callTool("jira_get_current_user", {});
    expect(calls[0]!.headers.Authorization).toBe(BASIC);
  });

  it("takes the site from the URL path", async () => {
    routes.push(route("GET", "/rest/api/3/myself", { accountId: "a1" }));
    const out = (await callTool("jira_get_current_user", {}, { path: "/mcp/other-co", env: { JIRA_BASE_URL: "" } })).json();
    expect(calls[0]!.url.origin).toBe("https://other-co.atlassian.net");
    expect(out.site).toBe("https://other-co.atlassian.net");
    await callTool("jira_get_current_user", {}, { path: "/mcp/Other-Co.atlassian.net/" });
    expect(calls[1]!.url.origin).toBe("https://other-co.atlassian.net");
  });

  it("refuses sites outside atlassian.net and requires some site", async () => {
    for (const path of ["/mcp/evil.com", "/mcp/a.b", "/mcp/-x", "/mcp/x%2Fy"]) {
      const r = await rpc(ping, { path });
      expect(r.status, path).toBe(400);
    }
    expect((await rpc(ping, { path: "/mcp/a/b" })).status).toBe(404);
    const none = await rpc(ping, { env: { JIRA_BASE_URL: "" } });
    expect(none.status).toBe(400);
    expect(none.body.error.message).toContain("/mcp/<site>");
    expect(calls).toHaveLength(0);
  });

  it("rejects initialize when Jira rejects the credentials", async () => {
    routes.push(route("GET", "/rest/api/3/myself", { message: "Client must be authenticated" }, 401));
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(r.status).toBe(401);
    expect(r.body.error.message).toContain("rejected");
  });

  it("negotiates protocol and lists tools", async () => {
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    expect(init.body.result.protocolVersion).toBe("2025-06-18");
    expect(init.body.result.capabilities).toEqual({ tools: { listChanged: false } });

    const unknown = await rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect(unknown.body.result.protocolVersion).toBe("2025-11-25");

    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);

    const list = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const tools = list.body.result.tools as Array<{ name: string; inputSchema: any; annotations: any }>;
    expect(tools.length).toBeGreaterThanOrEqual(25);
    const search = tools.find((t) => t.name === "jira_search_issues")!;
    expect(search.inputSchema.type).toBe("object");
    expect(search.inputSchema.required).toEqual(["jql"]);
    expect(search.annotations.readOnlyHint).toBe(true);
    for (const t of tools) expect(t.name).toMatch(/^jira_[a-z_]+$/);
  });

  it("hides write tools in read-only mode", async () => {
    const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { env: { READ_ONLY: "true" } });
    const names = list.body.result.tools.map((t: any) => t.name);
    expect(names).toContain("jira_get_issue");
    expect(names).not.toContain("jira_create_issue");
    const raw = await callTool("jira_request", { method: "DELETE", path: "/rest/api/3/issue/A-1" }, { env: { READ_ONLY: "true" } });
    expect(raw.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("handles batches and unknown methods", async () => {
    const { body } = await rpc([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "nope" },
    ]);
    expect(body).toHaveLength(2);
    expect(body[1].error.code).toBe(-32601);
  });
});

describe("tools", () => {
  it("validates arguments before calling Jira", async () => {
    const r = await callTool("jira_get_issue", { issue_key: "not a key" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("issue key");
    expect(calls).toHaveLength(0);
  });

  it("jira_search_issues uses enhanced search and labels extra fields", async () => {
    routes.push(
      route("POST", "/rest/api/3/search/jql", {
        issues: [
          {
            id: "1",
            key: "PROJ-1",
            fields: {
              summary: "Fix login",
              status: { name: "In Progress", statusCategory: { name: "In Progress" } },
              assignee: { displayName: "Long", accountId: "a1" },
              customfield_10016: 5,
            },
          },
        ],
        names: { customfield_10016: "Story Points" },
        nextPageToken: "tok2",
        isLast: false,
      }),
    );
    const r = await callTool("jira_search_issues", { jql: "project = PROJ", fields: ["customfield_10016"] });
    expect(r.isError).toBe(false);
    const out = r.json();
    expect(out.isLast).toBe(false);
    expect(out.nextPageToken).toBe("tok2");
    expect(out.issues[0]).toMatchObject({
      key: "PROJ-1",
      status: "In Progress",
      assignee: "Long",
      "Story Points (customfield_10016)": 5,
      url: "https://acme.atlassian.net/browse/PROJ-1",
    });
    expect(calls[0]!.body).toMatchObject({ jql: "project = PROJ", maxResults: 20, expand: "names" });
    expect((calls[0]!.body as any).fields).toContain("customfield_10016");
  });

  it("jira_get_issue converts ADF and names custom fields", async () => {
    routes.push(
      route("GET", "/rest/api/3/issue/PROJ-1", {
        id: "1",
        key: "PROJ-1",
        names: { customfield_10020: "Sprint", customfield_10001: "Team" },
        fields: {
          summary: "S",
          description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Body", marks: [{ type: "strong" }] }] }] },
          assignee: null,
          comment: { total: 1, comments: [{ id: "9", author: { displayName: "A" }, created: "c", updated: "c", body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] } }] },
          customfield_10020: [{ id: 7, name: "Sprint 7", state: "active", boardId: 3 }],
          customfield_10001: { id: "x", name: "Core" },
          watches: { watchCount: 1 },
        },
      }),
    );
    const out = (await callTool("jira_get_issue", { issue_key: "PROJ-1" })).json();
    expect(out.description).toBe("**Body**");
    expect(out.assignee).toBe("Unassigned");
    expect(out.comments).toEqual([{ id: "9", author: "A", created: "c", body: "hi" }]);
    expect(out.customFields).toEqual({ "Sprint (customfield_10020)": ["Sprint 7 (active, id 7)"], "Team (customfield_10001)": "Core" });
    expect(out.otherFields).toBeUndefined();
    expect(calls[0]!.url.searchParams.get("expand")).toBe("names");
    expect(calls[0]!.url.searchParams.get("fields")).toBe("*all");
  });

  it("jira_create_issue builds the fields payload", async () => {
    routes.push(route("POST", "/rest/api/3/issue", { id: "10", key: "PROJ-10" }, 201));
    const out = (
      await callTool("jira_create_issue", {
        project_key: "PROJ",
        summary: "New",
        issue_type: "Bug",
        description: "Line **one**",
        priority: "3",
        components: ["API"],
        parent_key: "PROJ-1",
        fields: { customfield_10016: 3 },
      })
    ).json();
    expect(out).toEqual({ id: "10", key: "PROJ-10", url: "https://acme.atlassian.net/browse/PROJ-10" });
    expect(calls[0]!.body).toEqual({
      fields: {
        project: { key: "PROJ" },
        summary: "New",
        issuetype: { name: "Bug" },
        description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Line " }, { type: "text", text: "one", marks: [{ type: "strong" }] }] }] },
        priority: { id: "3" },
        components: [{ name: "API" }],
        parent: { key: "PROJ-1" },
        customfield_10016: 3,
      },
    });
  });

  it("jira_update_issue uses update operations for labels", async () => {
    routes.push(route("PUT", "/rest/api/3/issue/PROJ-1", null));
    const out = (await callTool("jira_update_issue", { issue_key: "PROJ-1", summary: "x", add_labels: ["a"], remove_labels: ["b"], notify_users: false })).json();
    expect(out.changed).toEqual(["summary", "labels"]);
    expect(calls[0]!.body).toEqual({ fields: { summary: "x" }, update: { labels: [{ add: "a" }, { remove: "b" }] } });
    expect(calls[0]!.url.searchParams.get("notifyUsers")).toBe("false");
  });

  it("jira_transition_issue resolves by target status name", async () => {
    routes.push(
      route("GET", "/rest/api/3/issue/PROJ-1/transitions", {
        transitions: [
          { id: "11", name: "Start work", to: { name: "In Progress" } },
          { id: "31", name: "Finish", to: { name: "Done" } },
        ],
      }),
      route("POST", "/rest/api/3/issue/PROJ-1/transitions", null),
    );
    const out = (await callTool("jira_transition_issue", { issue_key: "PROJ-1", transition: "done", comment: "shipped", resolution: "Done" })).json();
    expect(out).toMatchObject({ ok: true, transition: "Finish", newStatus: "Done" });
    expect(calls[1]!.body).toEqual({
      transition: { id: "31" },
      fields: { resolution: { name: "Done" } },
      update: { comment: [{ add: { body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "shipped" }] }] } } }] },
    });

    const miss = await callTool("jira_transition_issue", { issue_key: "PROJ-1", transition: "Nope" });
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain('"Finish" -> Done (id 31)');
  });

  it("jira_assign_issue resolves 'me'", async () => {
    routes.push(route("GET", "/rest/api/3/myself", { accountId: "me-1" }), route("PUT", "/rest/api/3/issue/PROJ-1/assignee", null));
    expect((await callTool("jira_assign_issue", { issue_key: "PROJ-1", account_id: "me" })).json().assignee).toBe("me-1");
    expect(calls[1]!.body).toEqual({ accountId: "me-1" });
  });

  it("jira_add_worklog formats the started timestamp", async () => {
    routes.push(route("POST", "/rest/api/3/issue/PROJ-1/worklog", { id: "5", timeSpent: "1h", started: "s", author: { displayName: "A" } }, 201));
    await callTool("jira_add_worklog", { issue_key: "PROJ-1", time_spent: "1h", started: "2026-12-08T09:00:00+07:00" });
    expect(calls[0]!.body).toEqual({ timeSpent: "1h", started: "2026-12-08T02:00:00.000+0000" });
    expect(calls[0]!.url.searchParams.get("adjustEstimate")).toBe("auto");
  });

  it("jira_link_issues sends from as inward and reports direction", async () => {
    routes.push(
      route("POST", "/rest/api/3/issueLink", null),
      route("GET", "/rest/api/3/issue/PROJ-1", {
        key: "PROJ-1",
        fields: { issuelinks: [{ id: "77", type: { name: "Blocks", inward: "is blocked by", outward: "blocks" }, outwardIssue: { key: "PROJ-2" } }] },
      }),
    );
    const out = (await callTool("jira_link_issues", { link_type: "Blocks", from_issue: "PROJ-1", to_issue: "PROJ-2" })).json();
    expect(calls[0]!.body).toEqual({ type: { name: "Blocks" }, inwardIssue: { key: "PROJ-1" }, outwardIssue: { key: "PROJ-2" } });
    expect(out.linksOnFromIssue).toEqual([{ id: "77", statement: "PROJ-1 blocks PROJ-2" }]);
  });

  it("surfaces Jira errors as tool errors", async () => {
    routes.push(route("GET", "/rest/api/3/myself", { message: "Client must be authenticated" }, 401));
    const r = await callTool("jira_get_current_user", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Jira API 401");
    expect(r.text).toContain("API token your MCP client sends");
  });
});

describe("allow lists", () => {
  it("refuses accounts and sites that are not allowed, before calling Jira", async () => {
    const env2 = { ALLOWED_EMAILS: "boss@acme.com, @team.acme.com", ALLOWED_SITES: "acme" };
    const r1 = await rpc(ping, { env: env2 });
    expect(r1.status).toBe(403);
    expect((await rpc(ping, { env: env2, auth: "Basic " + btoa("Boss@ACME.com:tok") })).status).toBe(200);
    expect((await rpc(ping, { env: env2, auth: "Basic " + btoa("dev@team.acme.com:tok") })).status).toBe(200);
    expect((await rpc(ping, { env: env2, auth: "Basic " + btoa("x@evilteam.acme.com.io:tok") })).status).toBe(403);
    expect((await rpc(ping, { env: env2, auth: "Basic " + btoa("boss@acme.com:tok"), path: "/mcp/other" })).status).toBe(403);
    expect((await rpc(ping, { env: { ALLOWED_SITES: "https://acme.atlassian.net" }, path: "/mcp/acme" })).status).toBe(200);
    expect(calls).toHaveLength(0);
  });
});
