import { describe, expect, it, vi } from "vitest";
import { JiraApiError, JiraClient } from "../src/jira/client.js";

const make = (fetchImpl: typeof fetch) =>
  new JiraClient({ baseUrl: "https://acme.atlassian.net/", email: "me@acme.com", apiToken: "tok", fetch: fetchImpl, sleep: async () => {} });

describe("JiraClient", () => {
  it("sends basic auth, JSON body and query params", async () => {
    const f = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ ok: 1 }));
    const data = await make(f as typeof fetch).post("/rest/api/3/search/jql", { jql: "x" }, { a: "1", b: undefined, c: ["x", "y"] });
    expect(data).toEqual({ ok: 1 });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://acme.atlassian.net/rest/api/3/search/jql?a=1&c=x%2Cy");
    const headers = init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Basic " + btoa("me@acme.com:tok"));
    expect(headers["Content-Type"]).toBe("application/json");
    expect(init!.body).toBe('{"jql":"x"}');
  });

  it("returns null for 204", async () => {
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    expect(await make(f as unknown as typeof fetch).put("/rest/api/3/issue/A-1", {})).toBeNull();
  });

  it("formats Jira error bodies", async () => {
    const f = vi.fn(async () =>
      Response.json({ errorMessages: ["Bad JQL"], errors: { summary: "required" } }, { status: 400, statusText: "Bad Request" }),
    );
    const err = (await make(f as unknown as typeof fetch).get("/rest/api/3/x").catch((e: unknown) => e)) as JiraApiError;
    expect(err).toBeInstanceOf(JiraApiError);
    expect(err.status).toBe(400);
    expect(err.message).toContain("Bad JQL; summary: required");
  });

  it("retries 429 honoring Retry-After, then succeeds", async () => {
    const sleep = vi.fn(async () => {});
    let n = 0;
    const f = vi.fn(async () => (++n < 3 ? new Response("slow", { status: 429, headers: { "Retry-After": "2" } }) : Response.json({ done: true })));
    const c = new JiraClient({ baseUrl: "https://acme.atlassian.net", email: "e", apiToken: "t", fetch: f as unknown as typeof fetch, sleep });
    expect(await c.post("/rest/api/3/issue", {})).toEqual({ done: true });
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("does not retry a 503 on POST", async () => {
    const f = vi.fn(async () => new Response("down", { status: 503 }));
    await expect(make(f as unknown as typeof fetch).post("/rest/api/3/issue", {})).rejects.toThrow("503");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("rejects paths outside /rest/", async () => {
    const f = vi.fn();
    await expect(make(f as unknown as typeof fetch).get("https://evil.com/x")).rejects.toThrow("/rest/");
    await expect(make(f as unknown as typeof fetch).get("/rest/api/3/../../x")).rejects.toThrow("Invalid");
    expect(f).not.toHaveBeenCalled();
  });
});
