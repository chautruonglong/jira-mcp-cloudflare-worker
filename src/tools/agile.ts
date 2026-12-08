import { z } from "zod";
import { defineTool, issueKey, maxResults, startAt } from "./define.js";
import { searchIssues } from "./search.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const agileTools = [
  defineTool({
    name: "jira_list_boards",
    title: "List boards",
    description: "List Jira Software boards (Scrum/Kanban), optionally for one project or by name.",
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
    access: "write",
    input: z.object({ sprint_id: z.number().int().positive(), issue_keys: z.array(issueKey).min(1).max(50) }),
    handler: async (args, ctx) => {
      await ctx.jira.post(`/rest/agile/1.0/sprint/${args.sprint_id}/issue`, { issues: args.issue_keys });
      return { ok: true, sprint_id: args.sprint_id, moved: args.issue_keys };
    },
  }),
];
