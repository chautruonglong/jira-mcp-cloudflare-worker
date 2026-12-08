import { z } from "zod";
import { simplifyUser } from "../jira/format.js";
import { defineTool, issueKey, maxResults, projectKey, startAt } from "./define.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const userTools = [
  defineTool({
    name: "jira_get_current_user",
    title: "Get current user",
    description: "Get the Jira user the API token belongs to (accountId, name, email, time zone). Useful to verify the connection.",
    toolset: "core",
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
    toolset: "core",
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
    toolset: "core",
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
    toolset: "projects",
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
    toolset: "projects",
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
    toolset: "projects",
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
    toolset: "projects",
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
    toolset: "projects",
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
  defineTool({
    name: "jira_list_project_components",
    title: "List project components",
    description: "List a project's components with their lead and default assignee.",
    toolset: "projects",
    access: "read",
    input: z.object({ project_key: projectKey, query: z.string().optional(), max_results: maxResults(50) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`/rest/api/3/project/${encodeURIComponent(args.project_key)}/component`, {
        query: args.query,
        maxResults: args.max_results,
      });
      return (data.values ?? []).map((c: any) => ({
        id: c.id,
        name: c.name,
        description: c.description || undefined,
        lead: c.lead?.displayName,
        assigneeType: c.assigneeType,
        issueCount: c.issueCount,
      }));
    },
  }),

  defineTool({
    name: "jira_create_component",
    title: "Create component",
    description: "Create a component in a project (needs project admin permission).",
    toolset: "projects",
    access: "write",
    input: z.object({
      project_key: projectKey,
      name: z.string().trim().min(1).max(255),
      description: z.string().optional(),
      lead_account_id: z.string().optional(),
      assignee_type: z.enum(["PROJECT_DEFAULT", "COMPONENT_LEAD", "PROJECT_LEAD", "UNASSIGNED"]).optional(),
    }),
    handler: async (args, ctx) => {
      const c = await ctx.jira.post<any>("/rest/api/3/component", {
        project: args.project_key,
        name: args.name,
        ...(args.description ? { description: args.description } : {}),
        ...(args.lead_account_id ? { leadAccountId: args.lead_account_id } : {}),
        ...(args.assignee_type ? { assigneeType: args.assignee_type } : {}),
      });
      return { id: c.id, name: c.name };
    },
  }),

  defineTool({
    name: "jira_get_field_options",
    title: "Get field options",
    description:
      "List the allowed values of a select/multi-select/cascading custom field. With project_key and issue_type it reads them from create " +
      "metadata (works for everyone); otherwise from the field's contexts (needs Jira admin).",
    toolset: "projects",
    access: "read",
    input: z.object({
      field_id: z.string().regex(/^(customfield_\d+|[a-z]+)$/i).describe("e.g. customfield_10050"),
      project_key: projectKey.optional(),
      issue_type: z.string().optional().describe("Issue type name or ID (with project_key)"),
      context_id: z.string().regex(/^\d+$/).optional(),
    }),
    handler: async (args, ctx) => {
      if (args.project_key && args.issue_type) {
        const base = `/rest/api/3/issue/createmeta/${encodeURIComponent(args.project_key)}/issuetypes`;
        let typeId = /^\d+$/.test(args.issue_type) ? args.issue_type : undefined;
        if (!typeId) {
          const types = await ctx.jira.get<any>(base, { maxResults: 100 });
          const found = (types.issueTypes ?? types.values ?? []).find((t: any) => t.name.toLowerCase() === args.issue_type!.toLowerCase());
          if (!found) throw new Error(`Issue type "${args.issue_type}" not found in ${args.project_key}`);
          typeId = found.id;
        }
        const meta = await ctx.jira.get<any>(`${base}/${typeId}`, { maxResults: 200 });
        const field = (meta.fields ?? meta.values ?? []).find((f: any) => (f.fieldId ?? f.key) === args.field_id);
        if (!field) throw new Error(`${args.field_id} is not on the create screen of ${args.project_key} / ${args.issue_type}`);
        return {
          field: field.name,
          options: (field.allowedValues ?? []).map((v: any) => ({
            id: v.id,
            value: v.value ?? v.name,
            ...(v.children?.length ? { children: v.children.map((c: any) => ({ id: c.id, value: c.value })) } : {}),
            ...(v.disabled ? { disabled: true } : {}),
          })),
        };
      }
      let contextId = args.context_id;
      const contexts = await ctx.jira.get<any>(`/rest/api/3/field/${args.field_id}/context`, { maxResults: 50 });
      if (!contextId) contextId = (contexts.values ?? []).find((c: any) => c.isGlobalContext)?.id ?? contexts.values?.[0]?.id;
      if (!contextId) throw new Error(`No contexts found for ${args.field_id}`);
      const opts = await ctx.jira.get<any>(`/rest/api/3/field/${args.field_id}/context/${contextId}/option`, { maxResults: 1000 });
      const all = (opts.values ?? []) as any[];
      return {
        contextId,
        contexts: (contexts.values ?? []).map((c: any) => ({ id: c.id, name: c.name, global: c.isGlobalContext })),
        options: all
          .filter((o) => !o.optionId)
          .map((o) => ({
            id: o.id,
            value: o.value,
            ...(o.disabled ? { disabled: true } : {}),
            ...(all.some((c) => c.optionId === o.id)
              ? { children: all.filter((c) => c.optionId === o.id).map((c) => ({ id: c.id, value: c.value })) }
              : {}),
          })),
      };
    },
  }),

  defineTool({
    name: "jira_create_version",
    title: "Create version(s)",
    description: "Create one or more versions (releases) in a project.",
    toolset: "projects",
    access: "write",
    input: z.object({
      project_key: projectKey,
      versions: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(255),
            description: z.string().optional(),
            start_date: ymd.optional(),
            release_date: ymd.optional(),
            released: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(50),
    }),
    handler: async (args, ctx) => {
      const project = await ctx.jira.get<any>(`/rest/api/3/project/${encodeURIComponent(args.project_key)}`);
      const results = [];
      for (const v of args.versions) {
        try {
          const created = await ctx.jira.post<any>("/rest/api/3/version", {
            projectId: Number(project.id),
            name: v.name,
            ...(v.description ? { description: v.description } : {}),
            ...(v.start_date ? { startDate: v.start_date } : {}),
            ...(v.release_date ? { releaseDate: v.release_date } : {}),
            ...(v.released !== undefined ? { released: v.released } : {}),
          });
          results.push({ name: v.name, id: created.id, ok: true });
        } catch (e) {
          results.push({ name: v.name, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return results;
    },
  }),

  defineTool({
    name: "jira_update_version",
    title: "Update / release version",
    description: "Rename a version, change its dates or description, release it (released: true) or archive it.",
    toolset: "projects",
    access: "write",
    input: z.object({
      version_id: z.string().regex(/^\d+$/),
      name: z.string().trim().min(1).max(255).optional(),
      description: z.string().optional(),
      start_date: ymd.optional(),
      release_date: ymd.optional(),
      released: z.boolean().optional(),
      archived: z.boolean().optional(),
    }),
    handler: async (args, ctx) => {
      const body: Record<string, unknown> = {};
      if (args.name !== undefined) body.name = args.name;
      if (args.description !== undefined) body.description = args.description;
      if (args.start_date !== undefined) body.startDate = args.start_date;
      if (args.release_date !== undefined) body.releaseDate = args.release_date;
      if (args.released !== undefined) body.released = args.released;
      if (args.archived !== undefined) body.archived = args.archived;
      if (!Object.keys(body).length) throw new Error("Nothing to update");
      const v = await ctx.jira.put<any>(`/rest/api/3/version/${args.version_id}`, body);
      return { id: v.id, name: v.name, released: v.released, archived: v.archived, releaseDate: v.releaseDate };
    },
  }),

  defineTool({
    name: "jira_list_project_statuses",
    title: "List project statuses",
    description: "List the statuses available in a project, per issue type, with their category (To Do / In Progress / Done).",
    toolset: "projects",
    access: "read",
    input: z.object({ project_key: projectKey }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any[]>(`/rest/api/3/project/${encodeURIComponent(args.project_key)}/statuses`);
      return (data ?? []).map((t: any) => ({
        issueType: t.name,
        statuses: (t.statuses ?? []).map((s: any) => ({ id: s.id, name: s.name, category: s.statusCategory?.name })),
      }));
    },
  }),

  defineTool({
    name: "jira_list_priorities",
    title: "List priorities",
    description: "List the priorities defined on the site.",
    toolset: "projects",
    access: "read",
    input: z.object({ project_key: z.string().optional().describe("Only priorities available in this project") }),
    handler: async (args, ctx) => {
      let projectId = args.project_key;
      if (projectId && !/^\d+$/.test(projectId)) projectId = (await ctx.jira.get<any>(`/rest/api/3/project/${encodeURIComponent(projectId)}`)).id;
      const data = await ctx.jira.get<any>("/rest/api/3/priority/search", { maxResults: 100, projectId });
      return (data.values ?? []).map((p: any) => ({ id: p.id, name: p.name, description: p.description || undefined, isDefault: p.isDefault || undefined }));
    },
  }),

  defineTool({
    name: "jira_list_labels",
    title: "List labels",
    description: "List labels used on the site (paged).",
    toolset: "projects",
    access: "read",
    input: z.object({ start_at: startAt, max_results: maxResults(1000, 1000) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>("/rest/api/3/label", { startAt: args.start_at, maxResults: args.max_results });
      return { total: data.total, isLast: data.isLast, labels: data.values ?? [] };
    },
  }),

  defineTool({
    name: "jira_search_filters",
    title: "Search saved filters",
    description: "Find saved filters by name (or list your favourites) and get their JQL to reuse with jira_search_issues.",
    toolset: "projects",
    access: "read",
    input: z.object({
      name: z.string().optional(),
      favourites_only: z.boolean().default(false),
      max_results: maxResults(50),
    }),
    handler: async (args, ctx) => {
      const map = (f: any) => ({ id: f.id, name: f.name, jql: f.jql, owner: f.owner?.displayName, description: f.description || undefined, url: f.viewUrl });
      if (args.favourites_only) {
        const favs = await ctx.jira.get<any[]>("/rest/api/3/filter/favourite", { expand: "jql" });
        return (favs ?? []).filter((f) => !args.name || f.name.toLowerCase().includes(args.name.toLowerCase())).map(map);
      }
      const data = await ctx.jira.get<any>("/rest/api/3/filter/search", {
        filterName: args.name,
        expand: "jql,description,owner,viewUrl",
        maxResults: args.max_results,
        orderBy: "name",
      });
      return (data.values ?? []).map(map);
    },
  }),
];
