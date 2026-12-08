import { z } from "zod";
import { summarizeIssue, type JiraIssue } from "../jira/format.js";
import { defineTool, type ToolContext } from "./define.js";

export const DEFAULT_SEARCH_FIELDS = [
  "summary", "status", "issuetype", "priority", "assignee", "project", "parent", "labels", "created", "updated", "duedate", "resolution",
];

interface SearchResponse {
  issues?: JiraIssue[];
  names?: Record<string, string>;
  nextPageToken?: string;
  isLast?: boolean;
}

export async function searchIssues(
  ctx: ToolContext,
  args: { jql: string; fields?: string[]; max_results: number; next_page_token?: string },
) {
  const extra = args.fields?.filter((f) => !DEFAULT_SEARCH_FIELDS.includes(f)) ?? [];
  const data = await ctx.jira.post<SearchResponse>("/rest/api/3/search/jql", {
    jql: args.jql,
    fields: [...DEFAULT_SEARCH_FIELDS, ...extra],
    maxResults: args.max_results,
    ...(args.next_page_token ? { nextPageToken: args.next_page_token } : {}),
    ...(extra.length ? { expand: "names" } : {}),
  });
  const issues = (data.issues ?? []).map((i) => summarizeIssue({ ...i, names: data.names }, ctx.baseUrl, extra));
  return {
    count: issues.length,
    isLast: data.isLast !== false && !data.nextPageToken,
    ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}),
    issues,
  };
}

const jql = z
  .string()
  .trim()
  .min(1)
  .describe(
    "JQL query. Must contain at least one restriction (e.g. project = PROJ); a bare ORDER BY is rejected. Examples: " +
      '"assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC", "project = PROJ AND sprint in openSprints()", ' +
      '"text ~ \\"login error\\" AND created >= -14d"',
  );

export const searchTools = [
  defineTool({
    name: "jira_search_issues",
    title: "Search issues (JQL)",
    description:
      "Search Jira issues with JQL using the enhanced search endpoint (POST /rest/api/3/search/jql). Returns compact rows " +
      "(key, summary, status, type, priority, assignee, parent, dates, url). Pass extra field IDs in `fields` to include them " +
      "(custom fields are labelled with their names). Results are paged with nextPageToken; keep calling until isLast is true " +
      "only if the question needs every result. In JQL, currentUser() is the API token owner.",
    toolset: "core",
    access: "read",
    input: z.object({
      jql,
      fields: z
        .array(z.string())
        .optional()
        .describe('Extra field IDs to return besides the default set, e.g. ["customfield_10016", "components", "fixVersions"]'),
      max_results: z.number().int().min(1).max(100).default(20).describe("Issues per page (1-100)"),
      next_page_token: z.string().optional().describe("nextPageToken from the previous page; send with the same jql"),
    }),
    handler: (args, ctx) => searchIssues(ctx, args),
  }),

  defineTool({
    name: "jira_count_issues",
    title: "Count issues (JQL)",
    description: "Get an approximate count of issues matching a JQL query (POST /rest/api/3/search/approximate-count). Cheaper than paging through a search.",
    toolset: "core",
    access: "read",
    input: z.object({ jql }),
    handler: async (args, ctx) => ctx.jira.post("/rest/api/3/search/approximate-count", { jql: args.jql }),
  }),
];
