import { z } from "zod";
import { simplifyUser } from "../jira/format.js";
import { defineTool, issueKey, maxResults, projectKey, startAt } from "./define.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const userTools = [
  defineTool({
    name: "jira_get_current_user",
    title: "Get current user",
    description: "Get the Jira user the API token belongs to (accountId, name, email, time zone). Useful to verify the connection.",
    access: "read",
    input: z.object({}),
    handler: async (_args, ctx) => {
      const me = await ctx.jira.get<any>("/rest/api/3/myself");
      return { ...simplifyUser(me), timeZone: me.timeZone, locale: me.locale, site: ctx.baseUrl };
    },
  }),

  defineTool({
    name: "jira_search_users",
    title: "Search users",
    description: "Find users by display name or email to get their accountId (needed for assignee, watcher and user fields).",
    access: "read",
    input: z.object({ query: z.string().trim().min(1), max_results: maxResults(20, 1000) }),
    handler: async (args, ctx) => {
      const users = await ctx.jira.get<any[]>("/rest/api/3/user/search", { query: args.query, maxResults: args.max_results });
      return (users ?? []).filter((u) => u.accountType !== "app").map(simplifyUser);
    },
  }),

  defineTool({
    name: "jira_get_assignable_users",
    title: "Get assignable users",
    description: "List users who can be assigned issues in a project, or a specific issue. Optionally filter by name.",
    access: "read",
    input: z
      .object({
        project_key: projectKey.optional(),
        issue_key: issueKey.optional(),
        query: z.string().optional(),
        max_results: maxResults(50, 1000),
      })
      .refine((a) => a.project_key || a.issue_key, "Give project_key or issue_key"),
    handler: async (args, ctx) => {
      const users = await ctx.jira.get<any[]>("/rest/api/3/user/assignable/search", {
        project: args.issue_key ? undefined : args.project_key,
        issueKey: args.issue_key,
        query: args.query,
        maxResults: args.max_results,
      });
      return (users ?? []).map(simplifyUser);
    },
  }),
];

export const projectTools = [
  defineTool({
    name: "jira_list_projects",
    title: "List projects",
    description: "List projects visible to the token owner, optionally filtered by name or key.",
    access: "read",
    input: z.object({ query: z.string().optional(), start_at: startAt, max_results: maxResults(50) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>("/rest/api/3/project/search", {
        query: args.query,
        startAt: args.start_at,
        maxResults: args.max_results,
        orderBy: "key",
      });
      return {
        total: data.total,
        isLast: data.isLast,
        projects: (data.values ?? []).map((p: any) => ({ id: p.id, key: p.key, name: p.name, type: p.projectTypeKey, style: p.style })),
      };
    },
  }),

  defineTool({
    name: "jira_get_project",
    title: "Get project",
    description: "Get a project's details: lead, issue types, components and versions.",
    access: "read",
    input: z.object({ project_key: projectKey }),
    handler: async (args, ctx) => {
      const p = await ctx.jira.get<any>(`/rest/api/3/project/${encodeURIComponent(args.project_key)}`, {
        expand: "description,lead,issueTypes",
      });
      return {
        id: p.id,
        key: p.key,
        name: p.name,
        type: p.projectTypeKey,
        style: p.style,
        description: p.description || undefined,
        lead: p.lead?.displayName,
        issueTypes: (p.issueTypes ?? []).map((t: any) => ({ id: t.id, name: t.name, subtask: t.subtask, hierarchyLevel: t.hierarchyLevel })),
        components: (p.components ?? []).map((c: any) => ({ id: c.id, name: c.name })),
        versions: (p.versions ?? []).map((v: any) => ({ id: v.id, name: v.name, released: v.released, archived: v.archived, releaseDate: v.releaseDate })),
      };
    },
  }),

  defineTool({
    name: "jira_get_create_metadata",
    title: "Get create metadata",
    description:
      "Without issue_type_id: list the issue types you can create in a project. With issue_type_id: list that type's fields " +
      "(ID, name, required, type, allowed values) to fill jira_create_issue correctly.",
    access: "read",
    input: z.object({ project_key: projectKey, issue_type_id: z.string().regex(/^\d+$/).optional() }),
    handler: async (args, ctx) => {
      const base = `/rest/api/3/issue/createmeta/${encodeURIComponent(args.project_key)}/issuetypes`;
      if (!args.issue_type_id) {
        const data = await ctx.jira.get<any>(base, { maxResults: 100 });
        return (data.issueTypes ?? data.values ?? []).map((t: any) => ({ id: t.id, name: t.name, subtask: t.subtask }));
      }
      const data = await ctx.jira.get<any>(`${base}/${args.issue_type_id}`, { maxResults: 200 });
      return (data.fields ?? data.values ?? []).map((f: any) => ({
        id: f.fieldId ?? f.key,
        name: f.name,
        required: f.required,
        type: f.schema?.type + (f.schema?.items ? `<${f.schema.items}>` : ""),
        ...(f.allowedValues?.length
          ? { allowedValues: f.allowedValues.slice(0, 50).map((v: any) => v.name ?? v.value ?? v.key ?? v.id) }
          : {}),
        ...(f.hasDefaultValue ? { hasDefaultValue: true } : {}),
      }));
    },
  }),

  defineTool({
    name: "jira_search_fields",
    title: "Search fields",
    description: 'Find field IDs by name, e.g. query "story points" -> customfield_10016. Use the IDs in search/get/create/update tools.',
    access: "read",
    input: z.object({
      query: z.string().optional(),
      type: z.enum(["custom", "system"]).optional(),
      max_results: maxResults(50),
    }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>("/rest/api/3/field/search", { query: args.query, type: args.type, maxResults: args.max_results });
      return (data.values ?? []).map((f: any) => ({
        id: f.id,
        name: f.name,
        custom: f.schema?.custom ? true : undefined,
        type: f.schema?.type + (f.schema?.items ? `<${f.schema.items}>` : ""),
        description: f.description || undefined,
      }));
    },
  }),

  defineTool({
    name: "jira_list_project_versions",
    title: "List project versions",
    description: "List a project's versions (releases), newest release date first.",
    access: "read",
    input: z.object({
      project_key: projectKey,
      status: z.enum(["released", "unreleased", "archived"]).optional(),
      query: z.string().optional(),
      max_results: maxResults(50),
    }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`/rest/api/3/project/${encodeURIComponent(args.project_key)}/version`, {
        status: args.status,
        query: args.query,
        orderBy: "-releaseDate",
        maxResults: args.max_results,
      });
      return (data.values ?? []).map((v: any) => ({
        id: v.id,
        name: v.name,
        released: v.released,
        archived: v.archived,
        startDate: v.startDate,
        releaseDate: v.releaseDate,
        description: v.description || undefined,
      }));
    },
  }),
];
