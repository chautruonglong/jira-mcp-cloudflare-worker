import { describe, expect, it } from "vitest";
import { ALL_TOOLS, parseToolsets } from "../src/tools/index.js";
import { timeInStatus } from "../src/tools/analytics.js";
import { callTool, installFetchMock, mock, route, rpc } from "./helpers.js";

installFetchMock();

const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

describe("tool registry", () => {
  it("has unique, well-formed names and a toolset for every tool", () => {
    const names = ALL_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of ALL_TOOLS) {
      expect(t.name).toMatch(/^jira_[a-z_]+$/);
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.toolset).toBeTruthy();
    }
    expect(names.length).toBeGreaterThanOrEqual(80);
  });

  it("parses TOOLSETS", () => {
    expect(parseToolsets(undefined).size).toBe(12);
    expect([...parseToolsets("core,agile")]).toEqual(["core", "agile"]);
    expect(parseToolsets("all,-jsm,-forms").has("jsm")).toBe(false);
    expect(() => parseToolsets("core,nope")).toThrow("nope");
  });

  it("filters tools/list by TOOLSETS and rejects bad values", async () => {
    const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { env: { TOOLSETS: "jsm" } });
    const names: string[] = list.body.result.tools.map((t: any) => t.name);
    expect(names.every((n) => n.startsWith("jira_jsm_"))).toBe(true);
    const bad = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { env: { TOOLSETS: "core,bogus" } });
    expect(bad.status).toBe(500);
    expect(bad.body.error.message).toContain("bogus");
  });

  it("marks delete tools destructive", async () => {
    const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const del = list.body.result.tools.find((t: any) => t.name === "jira_delete_issue");
    expect(del.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("issues", () => {
  it("bulk create reports per-item failures", async () => {
    mock.routes.push(
      route("POST", "/rest/api/3/issue/bulk", {
        issues: [{ id: "1", key: "P-1" }],
        errors: [{ failedElementNumber: 1, elementErrors: { errors: { summary: "too long" } } }],
      }, 201),
    );
    const out = (
      await callTool("jira_create_issues_bulk", {
        issues: [
          { project_key: "P", summary: "a", issue_type: "Task" },
          { project_key: "P", summary: "b", issue_type: "Task" },
        ],
      })
    ).json();
    expect(out.created).toEqual([{ id: "1", key: "P-1", url: "https://acme.atlassian.net/browse/P-1" }]);
    expect(out.failed).toEqual([{ index: 1, summary: "b", errors: ["summary: too long"] }]);
    expect((mock.calls[0]!.body as any).issueUpdates).toHaveLength(2);
  });

  it("delete passes deleteSubtasks", async () => {
    mock.routes.push(route("DELETE", "/rest/api/3/issue/P-1", null));
    await callTool("jira_delete_issue", { issue_key: "P-1", delete_subtasks: true });
    expect(mock.calls[0]!.url.searchParams.get("deleteSubtasks")).toBe("true");
  });

  it("reads bulk task status", async () => {
    mock.routes.push(route("GET", "/rest/api/3/bulk/queue/t1", { status: "COMPLETE", progressPercent: 100, totalIssueCount: 2 }));
    expect((await callTool("jira_get_bulk_task", { task_id: "t1" })).json()).toMatchObject({ taskId: "t1", status: "COMPLETE", totalIssueCount: 2 });
  });
});

describe("attachments", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  it("returns images as image content and text files as text", async () => {
    mock.routes.push(
      route("GET", "/rest/api/3/attachment/10", { id: "10", filename: "shot.png", mimeType: "image/png", size: 4, content: "https://x/10" }),
      route("GET", "/rest/api/3/attachment/content/10", png, 200, { "Content-Type": "image/png" }),
      route("GET", "/rest/api/3/attachment/11", { id: "11", filename: "app.log", mimeType: "application/octet-stream", size: 5 }),
      route("GET", "/rest/api/3/attachment/content/11", new TextEncoder().encode("hello"), 200, { "Content-Type": "application/octet-stream" }),
    );
    const img = await callTool("jira_get_attachment", { attachment_id: "10" });
    expect(img.content[1]).toEqual({ type: "image", data: btoa("\x89PNG"), mimeType: "image/png" });
    expect(mock.calls[1]!.url.searchParams.get("redirect")).toBe("false");
    const txt = await callTool("jira_get_attachment", { attachment_id: "11" });
    expect(txt.content[1]).toEqual({ type: "text", text: "hello" });
  });

  it("enforces the size limit", async () => {
    mock.routes.push(
      route("GET", "/rest/api/3/attachment/12", { id: "12", filename: "big.zip", mimeType: "application/zip", size: 9e9 }),
      route("GET", "/rest/api/3/attachment/content/12", new Uint8Array(200_000), 200, { "Content-Type": "application/zip" }),
    );
    const r = await callTool("jira_get_attachment", { attachment_id: "12", max_mb: 0.1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("limit");
  });

  it("collects issue images newest first", async () => {
    mock.routes.push(
      route("GET", "/rest/api/3/issue/P-1", {
        key: "P-1",
        fields: {
          attachment: [
            { id: "1", filename: "old.png", mimeType: "image/png", created: "2026-01-01" },
            { id: "2", filename: "doc.pdf", mimeType: "application/pdf", created: "2026-03-01" },
            { id: "3", filename: "new.png", mimeType: "image/png", created: "2026-02-01" },
          ],
        },
      }),
      route("GET", "/rest/api/3/attachment/thumbnail/3", png, 200, { "Content-Type": "image/png" }),
      route("GET", "/rest/api/3/attachment/thumbnail/1", png, 200, { "Content-Type": "image/png" }),
    );
    const r = await callTool("jira_get_issue_images", { issue_key: "P-1", thumbnails: true });
    expect(r.content.filter((c) => c.type === "image")).toHaveLength(2);
    expect(r.content[0].text).toContain("new.png");
  });

  it("uploads multipart with the XSRF bypass header", async () => {
    mock.routes.push(route("POST", "/rest/api/3/issue/P-1/attachments", [{ id: "9", filename: "a.txt", mimeType: "text/plain", size: 2 }]));
    const out = (await callTool("jira_add_attachment", { issue_key: "P-1", filename: "a.txt", content_text: "hi" })).json();
    expect(out[0]).toMatchObject({ id: "9", filename: "a.txt" });
    const call = mock.calls[0]!;
    expect(call.headers["X-Atlassian-Token"]).toBe("no-check");
    expect(call.headers["Content-Type"]).toBeUndefined();
    const file = (call.body as FormData).get("file") as File;
    expect(file.name).toBe("a.txt");
    expect(await file.text()).toBe("hi");
  });

  it("requires exactly one content input", async () => {
    const r = await callTool("jira_add_attachment", { issue_key: "P-1", filename: "a.txt" });
    expect(r.isError).toBe(true);
  });
});

describe("links, worklogs, comments", () => {
  it("adds remote links idempotently by URL", async () => {
    mock.routes.push(route("POST", "/rest/api/3/issue/P-1/remotelink", { id: 5 }, 201));
    await callTool("jira_add_remote_link", { issue_key: "P-1", url: "https://github.com/o/r/pull/1", title: "PR #1", relationship: "implemented by" });
    expect(mock.calls[0]!.body).toEqual({
      globalId: "https://github.com/o/r/pull/1",
      relationship: "implemented by",
      object: { url: "https://github.com/o/r/pull/1", title: "PR #1" },
    });
  });

  it("removes a watcher by accountId query", async () => {
    mock.routes.push(route("DELETE", "/rest/api/3/issue/P-1/watchers", null));
    await callTool("jira_remove_watcher", { issue_key: "P-1", account_id: "abc" });
    expect(mock.calls[0]!.url.searchParams.get("accountId")).toBe("abc");
  });

  it("updates a worklog", async () => {
    mock.routes.push(route("PUT", "/rest/api/3/issue/P-1/worklog/77", { id: "77", timeSpent: "2h" }));
    await callTool("jira_update_worklog", { issue_key: "P-1", worklog_id: "77", time_spent: "2h", comment: "x" });
    expect(mock.calls[0]!.body).toEqual({ timeSpent: "2h", comment: adf("x") });
  });
});

describe("agile", () => {
  it("moves issues to backlog and updates sprints", async () => {
    mock.routes.push(
      route("POST", "/rest/agile/1.0/backlog/issue", null),
      route("POST", "/rest/agile/1.0/sprint/9", { id: 9, name: "S9", state: "active", originBoardId: 3 }),
    );
    await callTool("jira_move_issues_to_backlog", { issue_keys: ["P-1", "P-2"] });
    expect(mock.calls[0]!.body).toEqual({ issues: ["P-1", "P-2"] });
    const s = (await callTool("jira_update_sprint", { sprint_id: 9, state: "active", start_date: "2026-12-08T09:00:00+07:00", end_date: "2026-12-22T09:00:00+07:00" })).json();
    expect(s).toMatchObject({ id: 9, state: "active", boardId: 3 });
    expect(mock.calls[1]!.body).toEqual({ state: "active", startDate: "2026-12-08T09:00:00+07:00", endDate: "2026-12-22T09:00:00+07:00" });
  });

  it("reports partial rank failures", async () => {
    mock.routes.push(route("PUT", "/rest/agile/1.0/issue/rank", { entries: [{ issueKey: "P-2", status: 400, errors: ["nope"] }, { issueKey: "P-1", status: 200 }] }, 207));
    const out = (await callTool("jira_rank_issues", { issue_keys: ["P-1", "P-2"], before_issue: "P-9" })).json();
    expect(out).toEqual({ ok: false, failed: [{ issue: "P-2", errors: ["nope"] }] });
  });

  it("lists board backlog with compact rows", async () => {
    mock.routes.push(route("GET", "/rest/agile/1.0/board/3/backlog", { total: 1, startAt: 0, issues: [{ id: "1", key: "P-1", fields: { summary: "x" } }] }));
    const out = (await callTool("jira_get_board_backlog", { board_id: 3 })).json();
    expect(out.issues[0]).toMatchObject({ key: "P-1", summary: "x" });
  });
});

describe("projects and metadata", () => {
  it("reads field options from create metadata", async () => {
    mock.routes.push(
      route("GET", "/rest/api/3/issue/createmeta/P/issuetypes", { issueTypes: [{ id: "10001", name: "Bug" }] }),
      route("GET", "/rest/api/3/issue/createmeta/P/issuetypes/10001", {
        fields: [{ fieldId: "customfield_1", name: "Env", allowedValues: [{ id: "1", value: "Prod", children: [{ id: "2", value: "EU" }] }] }],
      }),
    );
    const out = (await callTool("jira_get_field_options", { field_id: "customfield_1", project_key: "P", issue_type: "bug" })).json();
    expect(out).toEqual({ field: "Env", options: [{ id: "1", value: "Prod", children: [{ id: "2", value: "EU" }] }] });
  });

  it("creates versions with the project ID", async () => {
    mock.routes.push(route("GET", "/rest/api/3/project/P", { id: "100", key: "P" }), route("POST", "/rest/api/3/version", { id: "5", name: "1.0" }, 201));
    const out = (await callTool("jira_create_version", { project_key: "P", versions: [{ name: "1.0", release_date: "2026-12-31" }] })).json();
    expect(out).toEqual([{ name: "1.0", id: "5", ok: true }]);
    expect(mock.calls[1]!.body).toEqual({ projectId: 100, name: "1.0", releaseDate: "2026-12-31" });
  });
});

describe("analytics", () => {
  it("computes time in status", () => {
    const h = (at: string, from: string, to: string) => ({ created: at, items: [{ field: "status", fromString: from, toString: to }] });
    const r = timeInStatus(
      "2026-01-01T00:00:00Z",
      "Done",
      [h("2026-01-02T00:00:00Z", "To Do", "In Progress"), h("2026-01-02T12:00:00Z", "In Progress", "Done")],
      Date.parse("2026-01-03T00:00:00Z"),
    );
    expect(r.perStatus).toEqual([
      { status: "To Do", hours: 24, days: 1, visits: 1 },
      { status: "In Progress", hours: 12, days: 0.5, visits: 1 },
      { status: "Done", hours: 12, days: 0.5, visits: 1 },
    ]);
  });

  it("builds a hierarchy with ancestors and children", async () => {
    mock.routes.push(
      route("GET", "/rest/api/3/issue/P-2", { id: "2", key: "P-2", fields: { summary: "story", issuetype: { name: "Story" }, parent: { key: "P-1" } } }),
      route("GET", "/rest/api/3/issue/P-1", { id: "1", key: "P-1", fields: { summary: "epic", issuetype: { name: "Epic" } } }),
      (url, init) => {
        if (url.pathname !== "/rest/api/3/search/jql") return undefined;
        const jql = JSON.parse(String(init.body)).jql as string;
        if (jql.startsWith("parent = P-2")) return Response.json({ issues: [{ id: "3", key: "P-3", fields: { summary: "sub", issuetype: { name: "Subtask" } } }] });
        return Response.json({ issues: [] });
      },
    );
    const out = (await callTool("jira_get_issue_hierarchy", { issue_key: "P-2" })).json();
    expect(out.ancestors).toEqual([{ key: "P-1", summary: "epic", type: "Epic" }]);
    expect(out.children).toEqual([{ key: "P-3", summary: "sub", type: "Subtask" }]);
    expect(out.descendantCount).toBe(1);
  });

  it("finds cross-project dependencies", async () => {
    mock.routes.push(
      route("POST", "/rest/api/3/search/jql", {
        issues: [
          {
            id: "1",
            key: "A-1",
            fields: {
              project: { key: "A" },
              status: { name: "To Do" },
              issuelinks: [
                { type: { name: "Blocks", inward: "is blocked by", outward: "blocks" }, inwardIssue: { key: "B-7", fields: { summary: "api", status: { name: "Open" } } } },
                { type: { name: "Relates", inward: "relates to", outward: "relates to" }, outwardIssue: { key: "A-2", fields: {} } },
              ],
            },
          },
        ],
      }),
    );
    const out = (await callTool("jira_get_dependencies", { jql: "project = A" })).json();
    expect(out.dependencies).toEqual([
      { from: "A-1", fromStatus: "To Do", relation: "is blocked by", linkType: "Blocks", to: "B-7", toSummary: "api", toStatus: "Open", crossProject: true },
    ]);
  });

  it("maps bulk changelog issue IDs back to keys", async () => {
    mock.routes.push(
      route("POST", "/rest/api/3/changelog/bulkfetch", {
        issueChangeLogs: [{ issueId: "10", changeHistories: [{ id: "1", created: "c", author: { displayName: "A" }, items: [{ field: "status", fromString: "a", toString: "b" }] }] }],
      }),
      route("POST", "/rest/api/3/search/jql", { issues: [{ id: "10", key: "P-1", fields: {} }] }),
    );
    const out = (await callTool("jira_get_changelogs_bulk", { issue_keys: ["P-1"], field_ids: ["status"] })).json();
    expect(out.issues).toEqual([{ key: "P-1", histories: [{ id: "1", author: "A", created: "c", changes: [{ field: "status", from: "a", to: "b" }] }] }]);
    expect((mock.calls[1]!.body as any).jql).toBe("id in (10)");
  });
});

describe("development info", () => {
  it("collects PRs, branches and commits per integration", async () => {
    mock.routes.push(
      route("GET", "/rest/api/3/issue/P-1", { id: "100", key: "P-1" }),
      route("GET", "/rest/dev-status/1.0/issue/summary", {
        summary: {
          pullrequest: { overall: { count: 1, state: "OPEN" }, byInstanceType: { GitHub: { count: 1 } } },
          branch: { overall: { count: 0 }, byInstanceType: {} },
          repository: { overall: { count: 1 }, byInstanceType: { GitHub: { count: 1 } } },
        },
      }),
      (url) =>
        url.pathname === "/rest/dev-status/1.0/issue/detail"
          ? Response.json(
              url.searchParams.get("dataType") === "pullrequest"
                ? { detail: [{ pullRequests: [{ id: "#1", name: "Fix", status: "OPEN", url: "u", author: { name: "L" }, source: { branch: "f" }, destination: { branch: "main" }, reviewers: [{ name: "K", approved: true }] }] }] }
                : { detail: [{ repositories: [{ name: "repo", commits: [{ displayId: "abc", message: "P-1 fix\nbody", author: { name: "L" } }] }] }] },
            )
          : undefined,
    );
    const out = (await callTool("jira_get_development_info", { issue_key: "P-1" })).json();
    expect(out.counts.pullrequest).toEqual({ count: 1, state: "OPEN" });
    expect(out.pullRequests[0]).toMatchObject({ title: "Fix", source: "f", destination: "main", reviewers: ["K (approved)"], tool: "GitHub" });
    expect(out.commits[0]).toMatchObject({ id: "abc", message: "P-1 fix", repository: "repo" });
    expect(mock.calls[2]!.url.searchParams.get("issueId")).toBe("100");
  });
});

describe("service management", () => {
  it("creates requests and sends the experimental header", async () => {
    mock.routes.push(route("POST", "/rest/servicedeskapi/request", { issueKey: "SD-1", issueId: "1", currentStatus: { status: "Open" }, _links: { web: "https://portal" } }, 201));
    const out = (
      await callTool("jira_jsm_create_request", {
        service_desk_id: "4",
        request_type_id: "12",
        summary: "VPN down",
        description: "since 9am",
        fields: { customfield_1: { value: "High" } },
        raise_on_behalf_of: "c@x.com",
      })
    ).json();
    expect(out).toMatchObject({ key: "SD-1", status: "Open", portalUrl: "https://portal" });
    expect(mock.calls[0]!.body).toEqual({
      serviceDeskId: "4",
      requestTypeId: "12",
      requestFieldValues: { summary: "VPN down", description: "since 9am", customfield_1: { value: "High" } },
      raiseOnBehalfOf: "c@x.com",
    });
    expect(mock.calls[0]!.headers["X-ExperimentalApi"]).toBe("opt-in");
  });

  it("flattens SLA cycles", async () => {
    mock.routes.push(
      route("GET", "/rest/servicedeskapi/request/SD-1/sla", {
        values: [
          {
            name: "Time to resolution",
            ongoingCycle: { breached: false, paused: false, goalDuration: { friendly: "8h" }, elapsedTime: { friendly: "2h" }, remainingTime: { friendly: "6h" }, breachTime: { friendly: "Today 17:00" } },
            completedCycles: [],
          },
        ],
      }),
    );
    expect((await callTool("jira_jsm_get_sla", { issue_key: "SD-1" })).json()).toEqual([
      { name: "Time to resolution", ongoing: { breached: false, paused: false, goal: "8h", elapsed: "2h", remaining: "6h", breachTime: "Today 17:00" }, completed: [] },
    ]);
  });

  it("adds internal notes", async () => {
    mock.routes.push(route("POST", "/rest/servicedeskapi/request/SD-1/comment", { id: "1", public: false, created: { iso8601: "t" } }, 201));
    await callTool("jira_jsm_add_comment", { issue_key: "SD-1", body: "checking", public: false });
    expect(mock.calls[0]!.body).toEqual({ body: "checking", public: false });
  });
});

describe("forms", () => {
  const formId = "1946b8b7-8f03-4dc0-ac2d-5fac0d960c6a";

  it("resolves the cloud ID and calls api.atlassian.com", async () => {
    mock.routes.push(
      route("GET", "/_edge/tenant_info", { cloudId: "cloud-1" }),
      route("GET", "api.atlassian.com/jira/forms/cloud/cloud-1/issue/P-1/form", [{ id: formId, name: "Intake", submitted: false, lock: false, internal: true }]),
    );
    const out = (await callTool("jira_list_forms", { issue_key: "P-1" })).json();
    expect(out).toEqual([{ id: formId, name: "Intake", submitted: false, locked: false, internal: true }]);
    expect(mock.calls[1]!.headers.Authorization).toMatch(/^Basic /);
  });

  it("converts answers from the question types", async () => {
    mock.routes.push(
      route("GET", "/_edge/tenant_info", { cloudId: "cloud-1" }),
      route("GET", `api.atlassian.com/jira/forms/cloud/cloud-1/issue/P-1/form/${formId}`, {
        id: formId,
        design: {
          questions: {
            "1": { label: "Name", type: "ts" },
            "2": { label: "Env", type: "cd", choices: [{ id: "10", label: "Prod" }, { id: "11", label: "Test" }] },
            "3": { label: "Owners", type: "um" },
            "4": { label: "Count", type: "no" },
            "5": { label: "When", type: "dt" },
            "6": { label: "Notes", type: "rt" },
          },
        },
      }),
      route("PUT", `api.atlassian.com/jira/forms/cloud/cloud-1/issue/P-1/form/${formId}`, {}),
    );
    await callTool("jira_update_form_answers", {
      issue_key: "P-1",
      form_id: formId,
      answers: [
        { question_id: "1", value: "hello" },
        { question_id: "2", value: "prod" },
        { question_id: "3", value: ["a", "b"] },
        { question_id: "4", value: 42 },
        { question_id: "5", value: "2026-12-08T09:30" },
        { question_id: "6", value: "**hi**" },
      ],
    });
    expect(mock.calls[2]!.body).toEqual({
      answers: {
        "1": { text: "hello" },
        "2": { choices: ["10"] },
        "3": { users: ["a", "b"] },
        "4": { text: "42" },
        "5": { date: "2026-12-08", time: "09:30" },
        "6": { adf: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "hi", marks: [{ type: "strong" }] }] }] } },
      },
    });

    const bad = await callTool("jira_update_form_answers", { issue_key: "P-1", form_id: formId, answers: [{ question_id: "2", value: "Staging" }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("Prod (10)");
  });
});

describe("raw requests", () => {
  it("allows service desk and dev-status paths but nothing else", async () => {
    mock.routes.push(route("GET", "/rest/servicedeskapi/info", { version: "x" }));
    expect((await callTool("jira_request", { method: "GET", path: "/rest/servicedeskapi/info" })).json()).toEqual({ version: "x" });
    expect((await callTool("jira_request", { method: "GET", path: "/rest/auth/1/session" })).isError).toBe(true);
  });
});
