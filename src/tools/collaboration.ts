import { z } from "zod";
import { toAdf } from "../jira/adf.js";
import { issuePath } from "../jira/client.js";
import { simplifyComment, simplifyUser, simplifyWorklog } from "../jira/format.js";
import { accountId, defineTool, issueKey, maxResults, richText, startAt } from "./define.js";

const visibility = z
  .object({ type: z.enum(["role", "group"]), value: z.string().min(1) })
  .optional()
  .describe('Restrict who can see it, e.g. {"type":"role","value":"Developers"}');

/** Jira expects worklog `started` as yyyy-MM-dd'T'HH:mm:ss.SSSZ, e.g. 2026-01-17T12:34:00.000+0000 */
export function toJiraDateTime(input?: string): string {
  const d = input ? new Date(input) : new Date();
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date/time "${input}"; use ISO 8601, e.g. 2026-12-08T09:00:00+07:00`);
  return d.toISOString().replace("Z", "+0000");
}

export const commentTools = [
  defineTool({
    name: "jira_get_comments",
    title: "Get comments",
    description: "List comments on an issue with Markdown bodies, newest first by default. Paged with start_at.",
    access: "read",
    input: z.object({
      issue_key: issueKey,
      order: z.enum(["newest", "oldest"]).default("newest"),
      start_at: startAt,
      max_results: maxResults(50),
    }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<{ comments?: unknown[]; total?: number; startAt?: number }>(issuePath(args.issue_key, "/comment"), {
        orderBy: args.order === "newest" ? "-created" : "created",
        startAt: args.start_at,
        maxResults: args.max_results,
      });
      return { total: data.total, startAt: data.startAt, comments: (data.comments ?? []).map(simplifyComment) };
    },
  }),

  defineTool({
    name: "jira_add_comment",
    title: "Add comment",
    description: "Add a comment to an issue. Body accepts Markdown (headings, lists, code blocks, links, bold/italic, tables).",
    access: "write",
    input: z.object({ issue_key: issueKey, body: richText, visibility }),
    handler: async (args, ctx) => {
      const c = await ctx.jira.post(issuePath(args.issue_key, "/comment"), {
        body: toAdf(args.body),
        ...(args.visibility ? { visibility: args.visibility } : {}),
      });
      return simplifyComment(c);
    },
  }),

  defineTool({
    name: "jira_update_comment",
    title: "Update comment",
    description: "Replace the body of an existing comment (only comments the token owner may edit).",
    access: "write",
    input: z.object({ issue_key: issueKey, comment_id: z.string().regex(/^\d+$/), body: richText, visibility }),
    handler: async (args, ctx) => {
      const c = await ctx.jira.put(issuePath(args.issue_key, `/comment/${args.comment_id}`), {
        body: toAdf(args.body),
        ...(args.visibility ? { visibility: args.visibility } : {}),
      });
      return simplifyComment(c);
    },
  }),
];

export const worklogTools = [
  defineTool({
    name: "jira_get_worklogs",
    title: "Get worklogs",
    description: "List time logged on an issue (author, started, timeSpent, comment).",
    access: "read",
    input: z.object({ issue_key: issueKey, start_at: startAt, max_results: maxResults(50, 5000) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<{ worklogs?: unknown[]; total?: number; startAt?: number }>(issuePath(args.issue_key, "/worklog"), {
        startAt: args.start_at,
        maxResults: args.max_results,
      });
      return { total: data.total, startAt: data.startAt, worklogs: (data.worklogs ?? []).map(simplifyWorklog) };
    },
  }),

  defineTool({
    name: "jira_add_worklog",
    title: "Log work",
    description: 'Log time on an issue. time_spent uses Jira duration format, e.g. "30m", "2h", "1d 4h".',
    access: "write",
    input: z.object({
      issue_key: issueKey,
      time_spent: z.string().trim().regex(/^(\d+(\.\d+)?\s*[wdhm]\s*)+$/i, 'Use Jira duration format, e.g. "1h 30m"'),
      started: z.string().optional().describe("When the work started, ISO 8601 (e.g. 2026-12-08T09:00:00+07:00). Default: now"),
      comment: richText.optional(),
      adjust_estimate: z.enum(["auto", "leave", "new", "manual"]).default("auto").describe("How to adjust the remaining estimate"),
      new_estimate: z.string().optional().describe('Remaining estimate when adjust_estimate is "new", e.g. "2d"'),
      reduce_by: z.string().optional().describe('Amount to reduce the estimate by when adjust_estimate is "manual"'),
    }),
    handler: async (args, ctx) => {
      const w = await ctx.jira.post(
        issuePath(args.issue_key, "/worklog"),
        {
          timeSpent: args.time_spent,
          started: toJiraDateTime(args.started),
          ...(args.comment !== undefined ? { comment: toAdf(args.comment) } : {}),
        },
        { adjustEstimate: args.adjust_estimate, newEstimate: args.new_estimate, reduceBy: args.reduce_by },
      );
      return simplifyWorklog(w);
    },
  }),
];

interface IssueLinkType {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

export const linkTools = [
  defineTool({
    name: "jira_list_link_types",
    title: "List issue link types",
    description: 'List the issue link types on this site (e.g. Blocks: "blocks" / "is blocked by").',
    access: "read",
    input: z.object({}),
    handler: async (_args, ctx) => {
      const data = await ctx.jira.get<{ issueLinkTypes?: IssueLinkType[] }>("/rest/api/3/issueLinkType");
      return (data.issueLinkTypes ?? []).map((t) => ({ id: t.id, name: t.name, outward: t.outward, inward: t.inward }));
    },
  }),

  defineTool({
    name: "jira_link_issues",
    title: "Link issues",
    description:
      "Link two issues so that `from_issue <outward description> to_issue`, e.g. link_type Blocks makes \"from_issue blocks to_issue\". " +
      "Returns the resulting links on from_issue so you can confirm the direction.",
    access: "write",
    input: z.object({
      link_type: z.string().min(1).describe("Link type name (e.g. Blocks, Relates, Duplicate, Cloners) or ID; see jira_list_link_types"),
      from_issue: issueKey,
      to_issue: issueKey,
      comment: richText.optional().describe("Optional comment added to from_issue"),
    }),
    handler: async (args, ctx) => {
      await ctx.jira.post("/rest/api/3/issueLink", {
        type: /^\d+$/.test(args.link_type) ? { id: args.link_type } : { name: args.link_type },
        inwardIssue: { key: args.from_issue },
        outwardIssue: { key: args.to_issue },
        ...(args.comment !== undefined ? { comment: { body: toAdf(args.comment) } } : {}),
      });
      const issue = await ctx.jira.get<{ fields?: { issuelinks?: Array<Record<string, any>> } }>(issuePath(args.from_issue), { fields: "issuelinks" });
      const links = (issue.fields?.issuelinks ?? []).map((l) => {
        const other = l.outwardIssue ?? l.inwardIssue;
        return { id: l.id, statement: `${args.from_issue} ${l.outwardIssue ? l.type?.outward : l.type?.inward} ${other?.key}` };
      });
      return { ok: true, linksOnFromIssue: links };
    },
  }),

  defineTool({
    name: "jira_get_watchers",
    title: "Get watchers",
    description: "List users watching an issue.",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<{ watchCount?: number; isWatching?: boolean; watchers?: unknown[] }>(issuePath(args.issue_key, "/watchers"));
      return { watchCount: data.watchCount, isWatching: data.isWatching, watchers: (data.watchers ?? []).map(simplifyUser) };
    },
  }),

  defineTool({
    name: "jira_add_watcher",
    title: "Add watcher",
    description: 'Add a watcher to an issue. account_id "me" adds the API token owner.',
    access: "write",
    input: z.object({ issue_key: issueKey, account_id: accountId }),
    handler: async (args, ctx) => {
      let id = args.account_id;
      if (id === "me") id = (await ctx.jira.get<{ accountId: string }>("/rest/api/3/myself")).accountId;
      await ctx.jira.post(issuePath(args.issue_key, "/watchers"), id);
      return { ok: true, key: args.issue_key, watcher: id };
    },
  }),
];
