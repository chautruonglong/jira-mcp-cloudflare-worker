import { adfToMarkdown, isAdfDoc } from "./adf.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export interface JiraIssue {
  id: string;
  key: string;
  fields?: Record<string, Json>;
  names?: Record<string, string>;
  changelog?: { histories?: Json[]; total?: number };
}

const compact = <T extends Record<string, unknown>>(o: T): Partial<T> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)) continue;
    out[k] = v;
  }
  return out as Partial<T>;
};

export function simplifyUser(u: Json) {
  if (!u || typeof u !== "object") return undefined;
  return compact({ accountId: u.accountId, displayName: u.displayName, email: u.emailAddress, active: u.active === false ? false : undefined });
}

/** Turn arbitrary Jira field values (options, users, sprints, ADF, ...) into compact, readable values. */
export function simplifyValue(v: Json): Json {
  if (v === null || v === undefined) return undefined;
  if (typeof v !== "object") return v;
  if (isAdfDoc(v)) return adfToMarkdown(v);
  if (Array.isArray(v)) {
    const arr = v.map(simplifyValue).filter((x) => x !== undefined);
    return arr.length ? arr : undefined;
  }
  if ("boardId" in v && "state" in v && "name" in v) return `${v.name} (${v.state}, id ${v.id})`;
  if ("accountId" in v && "displayName" in v) return v.displayName;
  if ("value" in v) return v.child?.value ? `${v.value} / ${v.child.value}` : v.value;
  if ("key" in v && "fields" in v) return v.key;
  if ("name" in v && typeof v.name === "string") return v.name;
  if ("displayName" in v) return v.displayName;
  return v;
}

export function browseUrl(baseUrl: string, key: string) {
  return `${baseUrl}/browse/${key}`;
}

export function summarizeIssue(issue: JiraIssue, baseUrl: string, extraFields: string[] = []) {
  const f = issue.fields ?? {};
  const row: Record<string, unknown> = compact({
    key: issue.key,
    summary: f.summary,
    status: f.status?.name,
    statusCategory: f.status?.statusCategory?.name,
    type: f.issuetype?.name,
    priority: f.priority?.name,
    assignee: f.assignee?.displayName ?? (f.assignee === null ? "Unassigned" : undefined),
    reporter: f.reporter?.displayName,
    project: f.project?.key,
    parent: f.parent ? compact({ key: f.parent.key, summary: f.parent.fields?.summary }) : undefined,
    labels: f.labels,
    created: f.created,
    updated: f.updated,
    duedate: f.duedate,
    resolution: f.resolution?.name,
    url: browseUrl(baseUrl, issue.key),
  });
  for (const name of extraFields) {
    if (name in row || !(name in f)) continue;
    const label = issue.names?.[name] ? `${issue.names[name]} (${name})` : name;
    const value = simplifyValue(f[name]);
    if (value !== undefined) row[label] = value;
  }
  return row;
}

const HANDLED_FIELDS = new Set([
  "summary", "status", "issuetype", "priority", "assignee", "reporter", "creator", "project", "parent", "labels",
  "created", "updated", "duedate", "resolution", "resolutiondate", "description", "environment", "components",
  "fixVersions", "versions", "timetracking", "subtasks", "issuelinks", "attachment", "comment", "worklog",
]);

const NOISY_FIELDS = new Set([
  "watches", "votes", "lastViewed", "workratio", "progress", "aggregateprogress", "aggregatetimeestimate",
  "aggregatetimeoriginalestimate", "aggregatetimespent", "timeestimate", "timeoriginalestimate", "timespent",
  "statuscategorychangedate", "issuerestriction", "thumbnail", "statusCategory", "security",
]);

export function detailIssue(issue: JiraIssue, baseUrl: string, opts: { commentLimit?: number } = {}) {
  const f = issue.fields ?? {};
  const out: Record<string, unknown> = {
    ...summarizeIssue(issue, baseUrl),
    assignee: simplifyUser(f.assignee) ?? (f.assignee === null ? "Unassigned" : undefined),
    reporter: simplifyUser(f.reporter),
    creator: f.creator && f.creator.accountId !== f.reporter?.accountId ? simplifyUser(f.creator) : undefined,
    resolutiondate: f.resolutiondate ?? undefined,
    description: f.description ? adfToMarkdown(f.description) : undefined,
    environment: f.environment ? adfToMarkdown(f.environment) : undefined,
    components: f.components?.map((c: Json) => c.name),
    fixVersions: f.fixVersions?.map((v: Json) => v.name),
    affectsVersions: f.versions?.map((v: Json) => v.name),
    timetracking: f.timetracking && Object.keys(f.timetracking).length
      ? compact({ originalEstimate: f.timetracking.originalEstimate, remainingEstimate: f.timetracking.remainingEstimate, timeSpent: f.timetracking.timeSpent })
      : undefined,
    subtasks: f.subtasks?.map((s: Json) => compact({ key: s.key, summary: s.fields?.summary, status: s.fields?.status?.name })),
    links: f.issuelinks?.map((l: Json) => {
      const other = l.outwardIssue ?? l.inwardIssue;
      return compact({
        id: l.id,
        relation: l.outwardIssue ? l.type?.outward : l.type?.inward,
        key: other?.key,
        summary: other?.fields?.summary,
        status: other?.fields?.status?.name,
      });
    }),
    attachments: f.attachment?.map((a: Json) =>
      compact({ id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.size, created: a.created, author: a.author?.displayName, url: a.content }),
    ),
  };

  if (f.comment) {
    const all: Json[] = f.comment.comments ?? [];
    const limit = opts.commentLimit ?? 10;
    out.commentTotal = f.comment.total ?? all.length;
    out.comments = limit > 0 ? all.slice(-limit).map(simplifyComment) : undefined;
  }
  if (f.worklog) out.worklogTotal = f.worklog.total;

  const custom: Record<string, unknown> = {};
  const other: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(f)) {
    if (HANDLED_FIELDS.has(id) || NOISY_FIELDS.has(id)) continue;
    const value = simplifyValue(raw);
    if (value === undefined || value === null || value === "") continue;
    if (id.startsWith("customfield_")) custom[issue.names?.[id] ? `${issue.names[id]} (${id})` : id] = value;
    else other[issue.names?.[id] ?? id] = value;
  }
  if (Object.keys(other).length) out.otherFields = other;
  if (Object.keys(custom).length) out.customFields = custom;

  if (issue.changelog?.histories) out.changelog = issue.changelog.histories.map(simplifyHistory);

  return compact(out);
}

export function simplifyComment(c: Json) {
  return compact({
    id: c.id,
    author: c.author?.displayName,
    created: c.created,
    updated: c.updated !== c.created ? c.updated : undefined,
    visibility: c.visibility ? `${c.visibility.type}: ${c.visibility.value}` : undefined,
    internal: c.jsdPublic === false ? true : undefined,
    body: adfToMarkdown(c.body),
  });
}

export function simplifyHistory(h: Json) {
  return compact({
    id: h.id,
    author: h.author?.displayName,
    created: h.created,
    changes: (h.items ?? []).map((i: Json) => compact({ field: i.field, from: i.fromString ?? i.from, to: i.toString ?? i.to })),
  });
}

export function simplifyWorklog(w: Json) {
  return compact({
    id: w.id,
    author: w.author?.displayName,
    started: w.started,
    timeSpent: w.timeSpent,
    timeSpentSeconds: w.timeSpentSeconds,
    comment: w.comment ? adfToMarkdown(w.comment) : undefined,
  });
}
