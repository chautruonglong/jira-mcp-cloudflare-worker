import { z } from "zod";
import { summarizeIssue, type JiraIssue } from "../jira/format.js";
import { defineTool, issueKey } from "./define.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const SD = "/rest/servicedeskapi";
const deskId = z.string().regex(/^\d+$/).describe("Service desk ID (see jira_jsm_list_service_desks)");
const start = z.number().int().min(0).default(0);
const limit = (d: number) => z.number().int().min(1).max(100).default(d);
const requestPath = (key: string, suffix = "") => `${SD}/request/${encodeURIComponent(key)}${suffix}`;

const friendly = (d: any) => d?.friendly ?? d?.iso8601 ?? undefined;

export const jsmTools = [
  defineTool({
    name: "jira_jsm_list_service_desks",
    title: "JSM: list service desks",
    description: "List Jira Service Management service desks (id, project key, name). Filter by project key to find one project's desk.",
    toolset: "jsm",
    access: "read",
    input: z.object({ project_key: z.string().optional() }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`${SD}/servicedesk`, { start: 0, limit: 100 });
      return (data.values ?? [])
        .filter((d: any) => !args.project_key || d.projectKey?.toLowerCase() === args.project_key.toLowerCase())
        .map((d: any) => ({ id: d.id, projectId: d.projectId, projectKey: d.projectKey, name: d.projectName }));
    },
  }),

  defineTool({
    name: "jira_jsm_list_queues",
    title: "JSM: list queues",
    description: "List the queues of a service desk with their JQL and issue counts.",
    toolset: "jsm",
    access: "read",
    input: z.object({ service_desk_id: deskId }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`${SD}/servicedesk/${args.service_desk_id}/queue`, { includeCount: true, limit: 100 });
      return (data.values ?? []).map((q: any) => ({ id: q.id, name: q.name, jql: q.jql, issueCount: q.issueCount }));
    },
  }),

  defineTool({
    name: "jira_jsm_get_queue_issues",
    title: "JSM: get queue issues",
    description: "List the issues currently in a service desk queue.",
    toolset: "jsm",
    access: "read",
    input: z.object({ service_desk_id: deskId, queue_id: z.string().regex(/^\d+$/), start, limit: limit(50) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`${SD}/servicedesk/${args.service_desk_id}/queue/${args.queue_id}/issue`, {
        start: args.start,
        limit: args.limit,
      });
      return {
        isLastPage: data.isLastPage,
        issues: (data.values ?? []).map((i: JiraIssue) => summarizeIssue(i, ctx.baseUrl)),
      };
    },
  }),

  defineTool({
    name: "jira_jsm_list_request_types",
    title: "JSM: list request types",
    description: "List the request types customers can raise on a service desk.",
    toolset: "jsm",
    access: "read",
    input: z.object({ service_desk_id: deskId, query: z.string().optional() }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`${SD}/servicedesk/${args.service_desk_id}/requesttype`, { searchQuery: args.query, limit: 100 });
      return (data.values ?? []).map((t: any) => ({ id: t.id, name: t.name, description: t.description || undefined, issueTypeId: t.issueTypeId }));
    },
  }),

  defineTool({
    name: "jira_jsm_get_request_type_fields",
    title: "JSM: get request type fields",
    description: "List the fields of a request type (required flag, type, valid values) to fill jira_jsm_create_request.",
    toolset: "jsm",
    access: "read",
    input: z.object({ service_desk_id: deskId, request_type_id: z.string().regex(/^\d+$/) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(`${SD}/servicedesk/${args.service_desk_id}/requesttype/${args.request_type_id}/field`);
      return {
        canRaiseOnBehalfOf: data.canRaiseOnBehalfOf,
        canAddRequestParticipants: data.canAddRequestParticipants,
        fields: (data.requestTypeFields ?? []).map((f: any) => ({
          fieldId: f.fieldId,
          name: f.name,
          required: f.required,
          type: f.jiraSchema?.type + (f.jiraSchema?.items ? `<${f.jiraSchema.items}>` : ""),
          ...(f.validValues?.length ? { validValues: f.validValues.slice(0, 50).map((v: any) => ({ value: v.value, label: v.label })) } : {}),
        })),
      };
    },
  }),

  defineTool({
    name: "jira_jsm_create_request",
    title: "JSM: create customer request",
    description:
      "Raise a customer request on a service desk (POST /rest/servicedeskapi/request). summary/description are plain text; other request " +
      "type fields go in `fields` keyed by fieldId (select values as {\"id\":\"...\"} or {\"value\":\"...\"}).",
    toolset: "jsm",
    access: "write",
    input: z.object({
      service_desk_id: deskId,
      request_type_id: z.string().regex(/^\d+$/),
      summary: z.string().trim().min(1).max(255),
      description: z.string().optional(),
      fields: z.record(z.string(), z.any()).optional(),
      raise_on_behalf_of: z.string().optional().describe("Customer email or accountId"),
      participants: z.array(z.string()).optional().describe("Account IDs to add as request participants"),
    }),
    handler: async (args, ctx) => {
      const r = await ctx.jira.post<any>(`${SD}/request`, {
        serviceDeskId: args.service_desk_id,
        requestTypeId: args.request_type_id,
        requestFieldValues: { summary: args.summary, ...(args.description ? { description: args.description } : {}), ...(args.fields ?? {}) },
        ...(args.raise_on_behalf_of ? { raiseOnBehalfOf: args.raise_on_behalf_of } : {}),
        ...(args.participants?.length ? { requestParticipants: args.participants } : {}),
      });
      return { key: r.issueKey, id: r.issueId, status: r.currentStatus?.status, portalUrl: r._links?.web, url: `${ctx.baseUrl}/browse/${r.issueKey}` };
    },
  }),

  defineTool({
    name: "jira_jsm_get_request",
    title: "JSM: get customer request",
    description: "Get a customer request as the portal sees it: request type, status, reporter, participants and field values.",
    toolset: "jsm",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => {
      const r = await ctx.jira.get<any>(requestPath(args.issue_key), { expand: "requestType,participant,status" });
      return {
        key: r.issueKey,
        requestType: r.requestType?.name,
        status: r.currentStatus?.status,
        statusCategory: r.currentStatus?.statusCategory,
        statusSince: friendly(r.currentStatus?.statusDate),
        reporter: r.reporter?.displayName,
        created: friendly(r.createdDate),
        participants: (r.participants?.values ?? []).map((p: any) => p.displayName),
        fields: (r.requestFieldValues ?? []).map((f: any) => ({
          fieldId: f.fieldId,
          label: f.label,
          value: f.value,
        })),
        portalUrl: r._links?.web,
      };
    },
  }),

  defineTool({
    name: "jira_jsm_get_sla",
    title: "JSM: get SLAs",
    description: "Get the SLA timers of a request (e.g. Time to first response, Time to resolution): goal, elapsed, remaining, breached, paused.",
    toolset: "jsm",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(requestPath(args.issue_key, "/sla"), { limit: 50 });
      return (data.values ?? []).map((s: any) => ({
        name: s.name,
        ongoing: s.ongoingCycle
          ? {
              breached: s.ongoingCycle.breached,
              paused: s.ongoingCycle.paused,
              goal: friendly(s.ongoingCycle.goalDuration),
              elapsed: friendly(s.ongoingCycle.elapsedTime),
              remaining: friendly(s.ongoingCycle.remainingTime),
              breachTime: friendly(s.ongoingCycle.breachTime),
            }
          : undefined,
        completed: (s.completedCycles ?? []).map((c: any) => ({
          breached: c.breached,
          goal: friendly(c.goalDuration),
          elapsed: friendly(c.elapsedTime),
          remaining: friendly(c.remainingTime),
          start: friendly(c.startTime),
          stop: friendly(c.stopTime),
        })),
      }));
    },
  }),

  defineTool({
    name: "jira_jsm_get_comments",
    title: "JSM: get request comments",
    description: "List request comments, showing which are public (visible to the customer) and which are internal notes.",
    toolset: "jsm",
    access: "read",
    input: z.object({
      issue_key: issueKey,
      visibility: z.enum(["all", "public", "internal"]).default("all"),
      start,
      limit: limit(50),
    }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(requestPath(args.issue_key, "/comment"), {
        public: args.visibility !== "internal",
        internal: args.visibility !== "public",
        start: args.start,
        limit: args.limit,
      });
      return {
        isLastPage: data.isLastPage,
        comments: (data.values ?? []).map((c: any) => ({
          id: c.id,
          author: c.author?.displayName,
          created: c.created?.iso8601,
          public: c.public,
          body: c.body,
        })),
      };
    },
  }),

  defineTool({
    name: "jira_jsm_add_comment",
    title: "JSM: add request comment",
    description: "Reply to a request. public: true sends it to the customer; false adds an internal note visible only to agents.",
    toolset: "jsm",
    access: "write",
    input: z.object({ issue_key: issueKey, body: z.string().trim().min(1), public: z.boolean() }),
    handler: async (args, ctx) => {
      const c = await ctx.jira.post<any>(requestPath(args.issue_key, "/comment"), { body: args.body, public: args.public });
      return { id: c.id, public: c.public, created: c.created?.iso8601 };
    },
  }),

  defineTool({
    name: "jira_jsm_add_participants",
    title: "JSM: add request participants",
    description: "Add people as participants of a customer request so they get updates.",
    toolset: "jsm",
    access: "write",
    input: z.object({ issue_key: issueKey, account_ids: z.array(z.string()).min(1).max(50) }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.post<any>(requestPath(args.issue_key, "/participant"), { accountIds: args.account_ids });
      return { participants: (data.values ?? []).map((p: any) => p.displayName) };
    },
  }),

  defineTool({
    name: "jira_jsm_get_approvals",
    title: "JSM: get approvals",
    description: "List approvals on a request with approvers, their decisions and whether you can answer.",
    toolset: "jsm",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.get<any>(requestPath(args.issue_key, "/approval"), { limit: 50 });
      return (data.values ?? []).map((a: any) => ({
        id: a.id,
        name: a.name,
        finalDecision: a.finalDecision,
        canAnswer: a.canAnswerApproval,
        created: friendly(a.createdDate),
        completed: friendly(a.completedDate),
        approvers: (a.approvers ?? []).map((x: any) => ({ name: x.approver?.displayName, decision: x.approverDecision })),
      }));
    },
  }),

  defineTool({
    name: "jira_jsm_answer_approval",
    title: "JSM: approve or decline",
    description: "Approve or decline a pending approval on a request as the API token owner.",
    toolset: "jsm",
    access: "write",
    input: z.object({ issue_key: issueKey, approval_id: z.string().regex(/^\d+$/), decision: z.enum(["approve", "decline"]) }),
    handler: async (args, ctx) => {
      const a = await ctx.jira.post<any>(requestPath(args.issue_key, `/approval/${args.approval_id}`), { decision: args.decision });
      return { id: a.id, name: a.name, finalDecision: a.finalDecision };
    },
  }),
];
