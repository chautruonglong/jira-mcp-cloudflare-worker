import { z } from "zod";
import { toAdf } from "../jira/adf.js";
import { issuePath } from "../jira/client.js";
import { browseUrl, detailIssue, simplifyHistory, type JiraIssue } from "../jira/format.js";
import { accountId, defineTool, issueKey, issueKeys, maxResults, projectKey, richText, startAt, type ToolContext } from "./define.js";

const idOrName = (v: string) => (/^\d+$/.test(v) ? { id: v } : { name: v });

const dueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .describe("Due date, YYYY-MM-DD");

const createIssueInput = z.object({
  project_key: projectKey,
  summary: z.string().trim().min(1).max(255),
  issue_type: z.string().trim().min(1).describe("Issue type name (Task, Bug, Story, Epic, Subtask...) or ID"),
  description: richText.optional(),
  assignee_account_id: accountId.optional(),
  priority: z.string().optional().describe("Priority name (e.g. High) or ID"),
  labels: z.array(z.string()).optional(),
  components: z.array(z.string()).optional().describe("Component names"),
  fix_versions: z.array(z.string()).optional().describe("Fix version names"),
  parent_key: issueKey.optional().describe("Parent issue key (epic for a story/task, or parent for a subtask)"),
  due_date: dueDate.optional(),
  fields: z.record(z.string(), z.any()).optional().describe("Additional raw Jira fields, merged last"),
});

function buildCreateFields(args: z.infer<typeof createIssueInput>): Record<string, unknown> {
  return {
    project: /^\d+$/.test(args.project_key) ? { id: args.project_key } : { key: args.project_key },
    summary: args.summary,
    issuetype: idOrName(args.issue_type),
    ...(args.description !== undefined ? { description: toAdf(args.description) } : {}),
    ...(args.assignee_account_id ? { assignee: { accountId: args.assignee_account_id } } : {}),
    ...(args.priority ? { priority: idOrName(args.priority) } : {}),
    ...(args.labels ? { labels: args.labels } : {}),
    ...(args.components ? { components: args.components.map((name) => ({ name })) } : {}),
    ...(args.fix_versions ? { fixVersions: args.fix_versions.map((name) => ({ name })) } : {}),
    ...(args.parent_key ? { parent: { key: args.parent_key } } : {}),
    ...(args.due_date ? { duedate: args.due_date } : {}),
    ...(args.fields ?? {}),
  };
}

async function getBulkTask(ctx: ToolContext, taskId: string) {
  const t = await ctx.jira.get<Record<string, unknown>>(`/rest/api/3/bulk/queue/${encodeURIComponent(taskId)}`);
  return {
    taskId,
    status: t.status,
    progressPercent: t.progressPercent,
    processedAccessibleIssues: t.processedAccessibleIssues,
    failedAccessibleIssues: t.failedAccessibleIssues,
    invalidOrInaccessibleIssueCount: t.invalidOrInaccessibleIssueCount,
    totalIssueCount: t.totalIssueCount,
  };
}

export const issueTools = [
  defineTool({
    name: "jira_get_issue",
    title: "Get issue",
    description:
      "Get one issue with its description (as Markdown), people, status, links, subtasks, attachments, the latest comments and every " +
      "non-empty custom field labelled by name. Add expand: [\"changelog\"] for recent history, or use jira_get_issue_changelog for the full history.",
    toolset: "core",
    access: "read",
    input: z.object({
      issue_key: issueKey,
      fields: z
        .array(z.string())
        .optional()
        .describe('Field IDs to return. Default: all fields ("*all"). Use e.g. ["summary","status","customfield_10016"] to keep the response small.'),
      expand: z
        .array(z.enum(["changelog", "renderedFields", "transitions", "editmeta", "operations"]))
        .optional()
        .describe("Extra sections to include"),
      comment_limit: z.number().int().min(0).max(100).default(10).describe("How many of the latest comments to include (0 = none)"),
      raw: z.boolean().default(false).describe("Return Jira's raw JSON instead of the simplified view"),
    }),
    handler: async (args, ctx) => {
      const expand = ["names", ...(args.expand ?? [])];
      const issue = await ctx.jira.get<JiraIssue & Record<string, unknown>>(issuePath(args.issue_key), {
        fields: args.fields?.length ? args.fields : "*all",
        expand,
      });
      if (args.raw) return issue;
      const out: Record<string, unknown> = detailIssue(issue, ctx.baseUrl, { commentLimit: args.comment_limit });
      if (Array.isArray(issue.transitions)) {
        out.availableTransitions = (issue.transitions as Array<{ id: string; name: string; to?: { name?: string } }>).map((t) => ({
          id: t.id,
          name: t.name,
          to: t.to?.name,
        }));
      }
      return out;
    },
  }),

  defineTool({
    name: "jira_get_issue_changelog",
    title: "Get issue changelog",
    description: "Get the change history of an issue (who changed which field, from/to, when), oldest first, paged.",
    toolset: "core",
    access: "read",
    input: z.object({ issue_key: issueKey, start_at: startAt, max_results: maxResults(50) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<{ values?: unknown[]; total?: number; isLast?: boolean; startAt?: number }>(
        issuePath(args.issue_key, "/changelog"),
        { startAt: args.start_at, maxResults: args.max_results },
      );
      return { total: data.total, startAt: data.startAt, isLast: data.isLast, histories: (data.values ?? []).map(simplifyHistory) };
    },
  }),

  defineTool({
    name: "jira_create_issue",
    title: "Create issue",
    description:
      "Create an issue (POST /rest/api/3/issue). Description accepts Markdown. For custom or other fields pass `fields` with Jira's raw " +
      "shapes, e.g. {\"customfield_10016\": 5, \"customfield_10020\": 42}. Use jira_get_create_metadata to see required fields and allowed values.",
    toolset: "core",
    access: "write",
    input: createIssueInput,
    handler: async (args, ctx) => {
      const created = await ctx.jira.post<{ id: string; key: string }>("/rest/api/3/issue", { fields: buildCreateFields(args) });
      return { id: created.id, key: created.key, url: browseUrl(ctx.baseUrl, created.key) };
    },
  }),

  defineTool({
    name: "jira_create_issues_bulk",
    title: "Create issues (bulk)",
    description:
      "Create up to 50 issues in one request (POST /rest/api/3/issue/bulk). Each item takes the same inputs as jira_create_issue. " +
      "Items that fail are reported individually; the others are still created.",
    toolset: "core",
    access: "write",
    input: z.object({ issues: z.array(createIssueInput).min(1).max(50) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.post<{
        issues?: Array<{ id: string; key: string }>;
        errors?: Array<{ failedElementNumber?: number; elementErrors?: { errorMessages?: string[]; errors?: Record<string, string> } }>;
      }>("/rest/api/3/issue/bulk", { issueUpdates: args.issues.map((i) => ({ fields: buildCreateFields(i) })) });
      return {
        created: (data.issues ?? []).map((i) => ({ id: i.id, key: i.key, url: browseUrl(ctx.baseUrl, i.key) })),
        failed: (data.errors ?? []).map((e) => ({
          index: e.failedElementNumber,
          summary: e.failedElementNumber !== undefined ? args.issues[e.failedElementNumber]?.summary : undefined,
          errors: [...(e.elementErrors?.errorMessages ?? []), ...Object.entries(e.elementErrors?.errors ?? {}).map(([k, v]) => `${k}: ${v}`)],
        })),
      };
    },
  }),

  defineTool({
    name: "jira_delete_issue",
    title: "Delete issue",
    description: "Permanently delete an issue. Fails if it has subtasks unless delete_subtasks is true. This cannot be undone.",
    toolset: "core",
    access: "write",
    annotations: { destructiveHint: true },
    input: z.object({ issue_key: issueKey, delete_subtasks: z.boolean().default(false) }),
    handler: async (args, ctx) => {
      await ctx.jira.delete(issuePath(args.issue_key), { deleteSubtasks: args.delete_subtasks });
      return { ok: true, deleted: args.issue_key };
    },
  }),

  defineTool({
    name: "jira_move_issues_to_project",
    title: "Move issues to another project",
    description:
      "Move issues to another project and/or issue type with Jira Cloud's bulk move (POST /rest/api/3/bulk/issues/move). Issues get new keys. " +
      "Field and status values are mapped with Jira's defaults. Waits up to ~20s for the move; otherwise returns a task ID for jira_get_bulk_task.",
    toolset: "core",
    access: "write",
    input: z.object({
      issue_keys: issueKeys(1000),
      target_project_key: projectKey,
      target_issue_type: z.string().trim().min(1).describe("Issue type name or ID in the target project"),
      target_parent_key: issueKey.optional().describe("New parent (required when moving subtasks)"),
      send_notification: z.boolean().default(true),
    }),
    handler: async (args, ctx) => {
      const project = await ctx.jira.get<{ id: string; key: string; issueTypes?: Array<{ id: string; name: string }> }>(
        `/rest/api/3/project/${encodeURIComponent(args.target_project_key)}`,
        { expand: "issueTypes" },
      );
      const type = /^\d+$/.test(args.target_issue_type)
        ? { id: args.target_issue_type }
        : project.issueTypes?.find((t) => t.name.toLowerCase() === args.target_issue_type.toLowerCase());
      if (!type) {
        throw new Error(
          `Issue type "${args.target_issue_type}" not found in ${project.key}. Available: ${(project.issueTypes ?? []).map((t) => t.name).join(", ")}`,
        );
      }
      let mappingKey = `${project.id},${type.id}`;
      if (args.target_parent_key) {
        const parent = await ctx.jira.get<{ id: string }>(issuePath(args.target_parent_key), { fields: "summary" });
        mappingKey += `,${parent.id}`;
      }
      const { taskId } = await ctx.jira.post<{ taskId: string }>("/rest/api/3/bulk/issues/move", {
        sendBulkNotification: args.send_notification,
        targetToSourcesMapping: {
          [mappingKey]: {
            inferClassificationDefaults: true,
            inferFieldDefaults: true,
            inferStatusDefaults: true,
            inferSubtaskTypeDefault: true,
            issueIdsOrKeys: args.issue_keys,
          },
        },
      });
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const task = await getBulkTask(ctx, taskId);
        if (task.status !== "ENQUEUED" && task.status !== "RUNNING") return task;
      }
      return { taskId, status: "RUNNING", note: "Still running; check with jira_get_bulk_task" };
    },
  }),

  defineTool({
    name: "jira_get_bulk_task",
    title: "Get bulk task status",
    description: "Check the progress and result of a bulk operation (e.g. a move started by jira_move_issues_to_project).",
    toolset: "core",
    access: "read",
    input: z.object({ task_id: z.string().trim().min(1) }),
    handler: (args, ctx) => getBulkTask(ctx, args.task_id),
  }),

  defineTool({
    name: "jira_update_issue",
    title: "Update issue",
    description:
      "Edit fields of an issue (PUT /rest/api/3/issue/{key}). Only the fields you pass are changed. Use add_labels/remove_labels to change " +
      "labels without replacing them. Status changes go through jira_transition_issue, assignee through jira_assign_issue.",
    toolset: "core",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      summary: z.string().trim().min(1).max(255).optional(),
      description: richText.optional(),
      priority: z.string().optional().describe("Priority name or ID"),
      labels: z.array(z.string()).optional().describe("Replace all labels"),
      add_labels: z.array(z.string()).optional(),
      remove_labels: z.array(z.string()).optional(),
      components: z.array(z.string()).optional().describe("Replace all components (names)"),
      fix_versions: z.array(z.string()).optional().describe("Replace all fix versions (names)"),
      due_date: dueDate.nullable().optional().describe("YYYY-MM-DD, or null to clear"),
      parent_key: issueKey.nullable().optional().describe("New parent key, or null to clear"),
      fields: z.record(z.string(), z.any()).optional().describe("Additional raw Jira fields, merged last (null clears a field)"),
      notify_users: z.boolean().default(true).describe("Send notification emails to watchers (false requires Jira admin or project admin permission)"),
    }),
    handler: async (args, ctx) => {
      const fields: Record<string, unknown> = {};
      if (args.summary !== undefined) fields.summary = args.summary;
      if (args.description !== undefined) fields.description = toAdf(args.description);
      if (args.priority !== undefined) fields.priority = idOrName(args.priority);
      if (args.labels !== undefined) fields.labels = args.labels;
      if (args.components !== undefined) fields.components = args.components.map((name) => ({ name }));
      if (args.fix_versions !== undefined) fields.fixVersions = args.fix_versions.map((name) => ({ name }));
      if (args.due_date !== undefined) fields.duedate = args.due_date;
      if (args.parent_key !== undefined) fields.parent = args.parent_key === null ? null : { key: args.parent_key };
      Object.assign(fields, args.fields ?? {});

      const update: Record<string, unknown[]> = {};
      const labelOps = [...(args.add_labels ?? []).map((l) => ({ add: l })), ...(args.remove_labels ?? []).map((l) => ({ remove: l }))];
      if (labelOps.length) {
        if (args.labels !== undefined) throw new Error("Use either labels or add_labels/remove_labels, not both");
        update.labels = labelOps;
      }

      if (!Object.keys(fields).length && !Object.keys(update).length) throw new Error("Nothing to update");
      await ctx.jira.put(
        issuePath(args.issue_key),
        { ...(Object.keys(fields).length ? { fields } : {}), ...(Object.keys(update).length ? { update } : {}) },
        { notifyUsers: args.notify_users ? undefined : false },
      );
      return { ok: true, key: args.issue_key, changed: [...Object.keys(fields), ...Object.keys(update)], url: browseUrl(ctx.baseUrl, args.issue_key) };
    },
  }),

  defineTool({
    name: "jira_assign_issue",
    title: "Assign issue",
    description: 'Assign an issue. account_id: an Atlassian account ID, "me" for the API token owner, or null to unassign.',
    toolset: "core",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      account_id: z.string().trim().min(1).nullable().describe('Account ID, "me", or null to unassign'),
    }),
    handler: async (args, ctx) => {
      let id = args.account_id;
      if (id === "me") id = (await ctx.jira.get<{ accountId: string }>("/rest/api/3/myself")).accountId;
      await ctx.jira.put(issuePath(args.issue_key, "/assignee"), { accountId: id });
      return { ok: true, key: args.issue_key, assignee: id ?? "Unassigned" };
    },
  }),
];
