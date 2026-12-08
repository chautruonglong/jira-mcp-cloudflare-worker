import { z } from "zod";
import { toAdf } from "../jira/adf.js";
import { issuePath } from "../jira/client.js";
import { simplifyComment, simplifyUser, simplifyWorklog } from "../jira/format.js";
import { accountId, defineTool, issueKey, maxResults, richText, startAt } from "./define.js";

const visibility = z
  .object({ type: z.enum(["role", "group"]), value: z.string().min(1) })
  .optional()
  .describe('Restrict who can see it, e.g. {"type":"role","value":"Developers"}');

/* eslint-disable @typescript-eslint/no-explicit-any */

const duration = z
  .string()
  .trim()
  .regex(/^(\d+(\.\d+)?\s*[wdhm]\s*)+$/i, 'Use Jira duration format, e.g. "1h 30m"')
  .describe('Jira duration, e.g. "30m", "2h", "1d 4h"');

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
    toolset: "comments",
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
    toolset: "comments",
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
    toolset: "comments",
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
  defineTool({
    name: "jira_delete_comment",
    title: "Delete comment",
    description: "Delete a comment from an issue. This cannot be undone.",
    toolset: "comments",
    access: "write",
    annotations: { destructiveHint: true },
    input: z.object({ issue_key: issueKey, comment_id: z.string().regex(/^\d+$/) }),
    handler: async (args, ctx) => {
      await ctx.jira.delete(issuePath(args.issue_key, `/comment/${args.comment_id}`));
      return { ok: true, deleted: args.comment_id };
    },
  }),
];

export const worklogTools = [
  defineTool({
    name: "jira_get_worklogs",
    title: "Get worklogs",
    description: "List time logged on an issue (author, started, timeSpent, comment).",
    toolset: "worklogs",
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
    toolset: "worklogs",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      time_spent: duration,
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
  defineTool({
    name: "jira_update_worklog",
    title: "Update worklog",
    description: "Change the time, start or comment of an existing worklog.",
    toolset: "worklogs",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      worklog_id: z.string().regex(/^\d+$/),
      time_spent: duration.optional(),
      started: z.string().optional().describe("ISO 8601 start time"),
      comment: richText.optional(),
      adjust_estimate: z.enum(["auto", "leave", "new"]).default("auto"),
      new_estimate: z.string().optional(),
    }),
    handler: async (args, ctx) => {
      const body: Record<string, unknown> = {};
      if (args.time_spent) body.timeSpent = args.time_spent;
      if (args.started) body.started = toJiraDateTime(args.started);
      if (args.comment !== undefined) body.comment = toAdf(args.comment);
      if (!Object.keys(body).length) throw new Error("Nothing to update");
      const w = await ctx.jira.put(issuePath(args.issue_key, `/worklog/${args.worklog_id}`), body, {
        adjustEstimate: args.adjust_estimate,
        newEstimate: args.new_estimate,
      });
      return simplifyWorklog(w);
    },
  }),

  defineTool({
    name: "jira_delete_worklog",
    title: "Delete worklog",
    description: "Delete a worklog entry. This cannot be undone.",
    toolset: "worklogs",
    access: "write",
    annotations: { destructiveHint: true },
    input: z.object({
      issue_key: issueKey,
      worklog_id: z.string().regex(/^\d+$/),
      adjust_estimate: z.enum(["auto", "leave", "new", "manual"]).default("auto"),
      new_estimate: z.string().optional(),
      increase_by: z.string().optional(),
    }),
    handler: async (args, ctx) => {
      await ctx.jira.delete(issuePath(args.issue_key, `/worklog/${args.worklog_id}`), {
        adjustEstimate: args.adjust_estimate,
        newEstimate: args.new_estimate,
        increaseBy: args.increase_by,
      });
      return { ok: true, deleted: args.worklog_id };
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
    toolset: "links",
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
    toolset: "links",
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
    toolset: "links",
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
    toolset: "links",
    access: "write",
    input: z.object({ issue_key: issueKey, account_id: accountId }),
    handler: async (args, ctx) => {
      let id = args.account_id;
      if (id === "me") id = (await ctx.jira.get<{ accountId: string }>("/rest/api/3/myself")).accountId;
      await ctx.jira.post(issuePath(args.issue_key, "/watchers"), id);
      return { ok: true, key: args.issue_key, watcher: id };
    },
  }),
  defineTool({
    name: "jira_delete_issue_link",
    title: "Delete issue link",
    description: "Remove a link between two issues by link ID (shown as `id` in jira_get_issue links).",
    toolset: "links",
    access: "write",
    annotations: { destructiveHint: true },
    input: z.object({ link_id: z.string().regex(/^\d+$/) }),
    handler: async (args, ctx) => {
      await ctx.jira.delete(`/rest/api/3/issueLink/${args.link_id}`);
      return { ok: true, deleted: args.link_id };
    },
  }),

  defineTool({
    name: "jira_get_remote_links",
    title: "Get remote links",
    description: "List web links attached to an issue (e.g. pull requests, docs, Confluence pages).",
    toolset: "links",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => {
      const links = await ctx.jira.get<Array<Record<string, any>>>(issuePath(args.issue_key, "/remotelink"));
      return (links ?? []).map((l) => ({
        id: l.id,
        title: l.object?.title,
        url: l.object?.url,
        summary: l.object?.summary,
        relationship: l.relationship,
        application: l.application?.name,
      }));
    },
  }),

  defineTool({
    name: "jira_add_remote_link",
    title: "Add remote link",
    description: "Attach a web link to an issue (e.g. a pull request or design doc). Re-using the same global_id updates the existing link.",
    toolset: "links",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      url: z.url(),
      title: z.string().trim().min(1),
      summary: z.string().optional(),
      relationship: z.string().optional().describe('e.g. "mentioned in", "implemented by"'),
      global_id: z.string().optional().describe("Stable ID to make the call idempotent (defaults to the URL)"),
      icon_url: z.url().optional(),
    }),
    handler: async (args, ctx) => {
      const res = await ctx.jira.post<{ id: number; self: string }>(issuePath(args.issue_key, "/remotelink"), {
        globalId: args.global_id ?? args.url,
        ...(args.relationship ? { relationship: args.relationship } : {}),
        object: {
          url: args.url,
          title: args.title,
          ...(args.summary ? { summary: args.summary } : {}),
          ...(args.icon_url ? { icon: { url16x16: args.icon_url, title: args.title } } : {}),
        },
      });
      return { ok: true, id: res?.id };
    },
  }),

  defineTool({
    name: "jira_delete_remote_link",
    title: "Delete remote link",
    description: "Remove a web link from an issue by its ID (see jira_get_remote_links).",
    toolset: "links",
    access: "write",
    annotations: { destructiveHint: true },
    input: z.object({ issue_key: issueKey, link_id: z.string().regex(/^\d+$/) }),
    handler: async (args, ctx) => {
      await ctx.jira.delete(issuePath(args.issue_key, `/remotelink/${args.link_id}`));
      return { ok: true, deleted: args.link_id };
    },
  }),

  defineTool({
    name: "jira_remove_watcher",
    title: "Remove watcher",
    description: 'Stop a user watching an issue. account_id "me" removes the API token owner.',
    toolset: "links",
    access: "write",
    input: z.object({ issue_key: issueKey, account_id: accountId }),
    handler: async (args, ctx) => {
      let id = args.account_id;
      if (id === "me") id = (await ctx.jira.get<{ accountId: string }>("/rest/api/3/myself")).accountId;
      await ctx.jira.delete(issuePath(args.issue_key, "/watchers"), { accountId: id });
      return { ok: true, key: args.issue_key, removed: id };
    },
  }),
];
