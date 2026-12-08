import { z } from "zod";
import { summarizeIssue, type JiraIssue } from "../jira/format.js";
import { defineTool, issueKey, maxResults, startAt, type ToolContext } from "./define.js";
import { DEFAULT_SEARCH_FIELDS, searchIssues } from "./search.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const isoDate = z.string().describe("ISO 8601 date-time, e.g. 2026-12-08T09:00:00+07:00");

const simplifySprint = (s: any) => ({
  id: s.id,
  name: s.name,
  state: s.state,
  startDate: s.startDate,
  endDate: s.endDate,
  completeDate: s.completeDate,
  goal: s.goal || undefined,
  boardId: s.originBoardId,
});

const boardIssuesInput = z.object({
  board_id: z.number().int().positive(),
  jql: z.string().optional().describe("Extra JQL filter"),
  fields: z.array(z.string()).optional().describe("Extra field IDs to include"),
  start_at: startAt,
  max_results: maxResults(50),
});

async function boardIssues(ctx: ToolContext, path: string, args: z.infer<typeof boardIssuesInput>) {
  const extra = args.fields?.filter((f) => !DEFAULT_SEARCH_FIELDS.includes(f)) ?? [];
  const data = await ctx.jira.get<any>(path, {
    jql: args.jql,
    fields: [...DEFAULT_SEARCH_FIELDS, ...extra],
    startAt: args.start_at,
    maxResults: args.max_results,
    ...(extra.length ? { expand: "names" } : {}),
  });
  return {
    total: data.total,
    startAt: data.startAt,
    issues: (data.issues ?? []).map((i: JiraIssue) => summarizeIssue({ ...i, names: data.names }, ctx.baseUrl, extra)),
  };
}

export const agileTools = [
  defineTool({
    name: "jira_list_boards",
    title: "List boards",
    description: "List Jira Software boards (Scrum/Kanban), optionally for one project or by name.",
    toolset: "agile",
    access: "read",
    input: z.object({
      project_key: z.string().optional(),
      name: z.string().optional(),
      type: z.enum(["scrum", "kanban", "simple"]).optional(),
      start_at: startAt,
      max_results: maxResults(50),
    }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>("/rest/agile/1.0/board", {
        projectKeyOrId: args.project_key,
        name: args.name,
        type: args.type,
        startAt: args.start_at,
        maxResults: args.max_results,
      });
      return {
        isLast: data.isLast,
        boards: (data.values ?? []).map((b: any) => ({ id: b.id, name: b.name, type: b.type, project: b.location?.projectKey })),
      };
    },
  }),

  defineTool({
    name: "jira_list_sprints",
    title: "List sprints",
    description: "List sprints of a Scrum board, filtered by state (default: active and future).",
    toolset: "agile",
    access: "read",
    input: z.object({
      board_id: z.number().int().positive(),
      states: z.array(z.enum(["active", "future", "closed"])).default(["active", "future"]),
      start_at: startAt,
      max_results: maxResults(50),
    }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`/rest/agile/1.0/board/${args.board_id}/sprint`, {
        state: args.states,
        startAt: args.start_at,
        maxResults: args.max_results,
      });
      return {
        isLast: data.isLast,
        sprints: (data.values ?? []).map((s: any) => ({
          id: s.id,
          name: s.name,
          state: s.state,
          startDate: s.startDate,
          endDate: s.endDate,
          completeDate: s.completeDate,
          goal: s.goal || undefined,
        })),
      };
    },
  }),

  defineTool({
    name: "jira_get_sprint_issues",
    title: "Get sprint issues",
    description: "List issues in a sprint (JQL sprint = <id>), optionally narrowed with extra JQL such as \"assignee = currentUser()\".",
    toolset: "agile",
    access: "read",
    input: z.object({
      sprint_id: z.number().int().positive(),
      extra_jql: z.string().optional().describe('Extra JQL ANDed with the sprint filter, e.g. "statusCategory != Done"'),
      fields: z.array(z.string()).optional(),
      max_results: maxResults(50),
      next_page_token: z.string().optional(),
    }),
    handler: (args, ctx) =>
      searchIssues(ctx, {
        jql: `sprint = ${args.sprint_id}${args.extra_jql ? ` AND (${args.extra_jql})` : ""} ORDER BY Rank ASC`,
        fields: args.fields,
        max_results: args.max_results,
        next_page_token: args.next_page_token,
      }),
  }),

  defineTool({
    name: "jira_move_issues_to_sprint",
    title: "Move issues to sprint",
    description: "Move up to 50 issues into a sprint (active or future).",
    toolset: "agile",
    access: "write",
    input: z.object({ sprint_id: z.number().int().positive(), issue_keys: z.array(issueKey).min(1).max(50) }),
    handler: async (args, ctx) => {
      await ctx.jira.post(`/rest/agile/1.0/sprint/${args.sprint_id}/issue`, { issues: args.issue_keys });
      return { ok: true, sprint_id: args.sprint_id, moved: args.issue_keys };
    },
  }),
  defineTool({
    name: "jira_get_board_issues",
    title: "Get board issues",
    description: "List issues on a board (works for Kanban boards too), optionally filtered with JQL.",
    toolset: "agile",
    access: "read",
    input: boardIssuesInput,
    handler: (args, ctx) => boardIssues(ctx, `/rest/agile/1.0/board/${args.board_id}/issue`, args),
  }),

  defineTool({
    name: "jira_get_board_backlog",
    title: "Get board backlog",
    description: "List issues in a board's backlog (not in any active or future sprint), in rank order.",
    toolset: "agile",
    access: "read",
    input: boardIssuesInput,
    handler: (args, ctx) => boardIssues(ctx, `/rest/agile/1.0/board/${args.board_id}/backlog`, args),
  }),

  defineTool({
    name: "jira_move_issues_to_backlog",
    title: "Move issues to backlog",
    description: "Remove up to 50 issues from their sprints and put them back in the backlog.",
    toolset: "agile",
    access: "write",
    input: z.object({ issue_keys: z.array(issueKey).min(1).max(50) }),
    handler: async (args, ctx) => {
      await ctx.jira.post("/rest/agile/1.0/backlog/issue", { issues: args.issue_keys });
      return { ok: true, moved: args.issue_keys };
    },
  }),

  defineTool({
    name: "jira_create_sprint",
    title: "Create sprint",
    description: "Create a future sprint on a Scrum board.",
    toolset: "agile",
    access: "write",
    input: z.object({
      board_id: z.number().int().positive(),
      name: z.string().trim().min(1).max(30),
      goal: z.string().optional(),
      start_date: isoDate.optional(),
      end_date: isoDate.optional(),
    }),
    handler: async (args, ctx) => {
      const s = await ctx.jira.post<any>("/rest/agile/1.0/sprint", {
        originBoardId: args.board_id,
        name: args.name,
        ...(args.goal ? { goal: args.goal } : {}),
        ...(args.start_date ? { startDate: args.start_date } : {}),
        ...(args.end_date ? { endDate: args.end_date } : {}),
      });
      return simplifySprint(s);
    },
  }),

  defineTool({
    name: "jira_update_sprint",
    title: "Update / start / close sprint",
    description:
      "Change a sprint's name, goal or dates, or change its state: state \"active\" starts a future sprint (needs start and end dates), " +
      "\"closed\" completes an active one (open issues move per board settings).",
    toolset: "agile",
    access: "write",
    input: z.object({
      sprint_id: z.number().int().positive(),
      name: z.string().trim().min(1).max(30).optional(),
      goal: z.string().optional(),
      state: z.enum(["future", "active", "closed"]).optional(),
      start_date: isoDate.optional(),
      end_date: isoDate.optional(),
    }),
    handler: async (args, ctx) => {
      const body: Record<string, unknown> = {};
      if (args.name !== undefined) body.name = args.name;
      if (args.goal !== undefined) body.goal = args.goal;
      if (args.state !== undefined) body.state = args.state;
      if (args.start_date !== undefined) body.startDate = args.start_date;
      if (args.end_date !== undefined) body.endDate = args.end_date;
      if (!Object.keys(body).length) throw new Error("Nothing to update");
      return simplifySprint(await ctx.jira.post<any>(`/rest/agile/1.0/sprint/${args.sprint_id}`, body));
    },
  }),

  defineTool({
    name: "jira_rank_issues",
    title: "Rank issues",
    description: "Reorder up to 50 issues on boards/backlogs: place them before or after another issue.",
    toolset: "agile",
    access: "write",
    input: z
      .object({
        issue_keys: z.array(issueKey).min(1).max(50),
        before_issue: issueKey.optional(),
        after_issue: issueKey.optional(),
      })
      .refine((a) => (a.before_issue === undefined) !== (a.after_issue === undefined), "Give exactly one of before_issue or after_issue"),
    handler: async (args, ctx) => {
      const res = await ctx.jira.put<any>("/rest/agile/1.0/issue/rank", {
        issues: args.issue_keys,
        ...(args.before_issue ? { rankBeforeIssue: args.before_issue } : { rankAfterIssue: args.after_issue }),
      });
      const failed = (res?.entries ?? []).filter((e: any) => e.status >= 400);
      return { ok: failed.length === 0, ...(failed.length ? { failed: failed.map((e: any) => ({ issue: e.issueKey ?? e.issueId, errors: e.errors })) } : {}) };
    },
  }),
];
