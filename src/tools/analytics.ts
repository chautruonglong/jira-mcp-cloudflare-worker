import { z } from "zod";
import { issuePath } from "../jira/client.js";
import { simplifyHistory, summarizeIssue, type JiraIssue } from "../jira/format.js";
import { defineTool, issueKey, issueKeys, type ToolContext } from "./define.js";
import { DEFAULT_SEARCH_FIELDS } from "./search.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const HOUR = 3600_000;
const round = (n: number) => Math.round(n * 100) / 100;

async function searchAll(ctx: ToolContext, jql: string, fields: string[], limit: number): Promise<JiraIssue[]> {
  const out: JiraIssue[] = [];
  let nextPageToken: string | undefined;
  do {
    const page = await ctx.jira.post<any>("/rest/api/3/search/jql", {
      jql,
      fields,
      maxResults: Math.min(100, limit - out.length),
      ...(nextPageToken ? { nextPageToken } : {}),
    });
    out.push(...(page.issues ?? []));
    nextPageToken = page.nextPageToken;
  } while (nextPageToken && out.length < limit);
  return out;
}

export function timeInStatus(created: string, currentStatus: string, histories: any[], now = Date.now()) {
  const changes = histories
    .flatMap((h) => (h.items ?? []).filter((i: any) => i.field === "status").map((i: any) => ({ at: Date.parse(h.created), from: i.fromString, to: i.toString, by: h.author?.displayName })))
    .sort((a, b) => a.at - b.at);
  const totals = new Map<string, { ms: number; visits: number }>();
  const add = (status: string, ms: number) => {
    const t = totals.get(status) ?? { ms: 0, visits: 0 };
    t.ms += Math.max(0, ms);
    t.visits += 1;
    totals.set(status, t);
  };
  let status = changes[0]?.from ?? currentStatus;
  let since = Date.parse(created);
  for (const c of changes) {
    add(status, c.at - since);
    status = c.to;
    since = c.at;
  }
  add(status, now - since);
  return {
    perStatus: [...totals.entries()].map(([name, t]) => ({ status: name, hours: round(t.ms / HOUR), days: round(t.ms / (24 * HOUR)), visits: t.visits })),
    transitions: changes.map((c) => ({ at: new Date(c.at).toISOString(), from: c.from, to: c.to, by: c.by })),
  };
}

export const analyticsTools = [
  defineTool({
    name: "jira_get_changelogs_bulk",
    title: "Get changelogs (bulk)",
    description: "Fetch change history for up to 100 issues in one call (POST /rest/api/3/changelog/bulkfetch), optionally only for some fields (e.g. status, assignee).",
    toolset: "analytics",
    access: "read",
    input: z.object({
      issue_keys: issueKeys(100),
      field_ids: z.array(z.string()).max(10).optional().describe('Only changes to these fields, e.g. ["status","assignee"]'),
      next_page_token: z.string().optional(),
    }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.post<any>("/rest/api/3/changelog/bulkfetch", {
        issueIdsOrKeys: args.issue_keys,
        maxResults: 1000,
        ...(args.field_ids ? { fieldIds: args.field_ids } : {}),
        ...(args.next_page_token ? { nextPageToken: args.next_page_token } : {}),
      });
      const logs: any[] = data.issueChangeLogs ?? [];
      const ids = logs.map((l) => l.issueId).filter(Boolean);
      const keyById = new Map<string, string>();
      if (ids.length) {
        for (const i of await searchAll(ctx, `id in (${ids.join(",")})`, ["summary"], ids.length)) keyById.set(String(i.id), i.key);
      }
      return {
        ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}),
        issues: logs.map((l) => ({ key: keyById.get(String(l.issueId)) ?? l.issueId, histories: (l.changeHistories ?? []).map(simplifyHistory) })),
      };
    },
  }),

  defineTool({
    name: "jira_get_time_in_status",
    title: "Get time in status",
    description: "Compute how long an issue spent in each status (hours/days, number of visits), its status transitions, and lead time if resolved.",
    toolset: "analytics",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => {
      const issue = await ctx.jira.get<any>(issuePath(args.issue_key), { fields: "created,status,resolutiondate,summary" });
      const histories: any[] = [];
      for (let startAt = 0, page = 0; page < 20; page++) {
        const data = await ctx.jira.get<any>(issuePath(args.issue_key, "/changelog"), { startAt, maxResults: 100 });
        histories.push(...(data.values ?? []));
        if (data.isLast !== false || !(data.values ?? []).length) break;
        startAt += data.values.length;
      }
      const f = issue.fields ?? {};
      const result = timeInStatus(f.created, f.status?.name, histories);
      const lead = f.resolutiondate ? (Date.parse(f.resolutiondate) - Date.parse(f.created)) / HOUR : undefined;
      return {
        key: issue.key,
        summary: f.summary,
        currentStatus: f.status?.name,
        created: f.created,
        resolved: f.resolutiondate ?? undefined,
        leadTimeDays: lead !== undefined ? round(lead / 24) : undefined,
        ...result,
      };
    },
  }),

  defineTool({
    name: "jira_get_issue_hierarchy",
    title: "Get issue hierarchy",
    description:
      "Show an issue's ancestors (parent, epic) and its descendants (children, subtasks) as a tree, e.g. everything under an epic with statuses.",
    toolset: "analytics",
    access: "read",
    input: z.object({
      issue_key: issueKey,
      depth: z.number().int().min(1).max(3).default(2).describe("Levels of children to load"),
      max_children: z.number().int().min(1).max(200).default(100).describe("Max children per issue"),
    }),
    handler: async (args, ctx) => {
      const root = await ctx.jira.get<JiraIssue>(issuePath(args.issue_key), { fields: DEFAULT_SEARCH_FIELDS });
      const ancestors: Array<Record<string, unknown>> = [];
      let parentKey = root.fields?.parent?.key as string | undefined;
      for (let i = 0; parentKey && i < 3; i++) {
        const p = await ctx.jira.get<JiraIssue>(issuePath(parentKey), { fields: DEFAULT_SEARCH_FIELDS });
        const { key, summary, type, status } = summarizeIssue(p, ctx.baseUrl);
        ancestors.unshift({ key, summary, type, status });
        parentKey = p.fields?.parent?.key;
      }
      let total = 0;
      const load = async (key: string, level: number): Promise<any[]> => {
        if (level > args.depth) return [];
        const kids = await searchAll(ctx, `parent = ${key} ORDER BY Rank ASC`, DEFAULT_SEARCH_FIELDS, args.max_children);
        total += kids.length;
        return Promise.all(
          kids.map(async (k) => {
            const { key: ck, summary, type, status, assignee } = summarizeIssue(k, ctx.baseUrl);
            const children = await load(k.key, level + 1);
            return { key: ck, summary, type, status, assignee, ...(children.length ? { children } : {}) };
          }),
        );
      };
      const children = await load(root.key, 1);
      const r = summarizeIssue(root, ctx.baseUrl);
      return { ancestors, issue: { key: r.key, summary: r.summary, type: r.type, status: r.status, url: r.url }, descendantCount: total, children };
    },
  }),

  defineTool({
    name: "jira_get_dependencies",
    title: "Get dependencies",
    description:
      "Collect issue links (blocks, depends on, relates...) for a set of issues given by JQL or keys. By default only links that cross project " +
      "boundaries are returned, which shows dependencies on other teams.",
    toolset: "analytics",
    access: "read",
    input: z
      .object({
        jql: z.string().optional(),
        issue_keys: issueKeys(100).optional(),
        cross_project_only: z.boolean().default(true),
        link_types: z.array(z.string()).optional().describe('Only these link type names, e.g. ["Blocks"]'),
        max_issues: z.number().int().min(1).max(500).default(200),
      })
      .refine((a) => a.jql || a.issue_keys, "Give jql or issue_keys"),
    handler: async (args, ctx) => {
      const jql = args.jql ?? `key in (${args.issue_keys!.join(",")})`;
      const issues = await searchAll(ctx, jql, ["summary", "status", "project", "issuelinks"], args.max_issues);
      const types = args.link_types?.map((t) => t.toLowerCase());
      const edges = issues.flatMap((i) =>
        ((i.fields?.issuelinks as any[]) ?? [])
          .map((l) => {
            const other = l.outwardIssue ?? l.inwardIssue;
            const otherProject = String(other?.key ?? "").split("-")[0];
            return {
              from: i.key,
              fromStatus: i.fields?.status?.name,
              relation: l.outwardIssue ? l.type?.outward : l.type?.inward,
              linkType: l.type?.name as string,
              to: other?.key,
              toSummary: other?.fields?.summary,
              toStatus: other?.fields?.status?.name,
              crossProject: otherProject !== i.fields?.project?.key,
            };
          })
          .filter((e) => (!args.cross_project_only || e.crossProject) && (!types || types.includes(String(e.linkType).toLowerCase()))),
      );
      return { issuesScanned: issues.length, dependencyCount: edges.length, dependencies: edges };
    },
  }),
];
