import { z } from "zod";
import { toAdf } from "../jira/adf.js";
import { defineTool, issueKey, projectKey } from "./define.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const formId = z.uuid().describe("Form ID (UUID) from jira_list_forms");
const formPath = (key: string, id?: string) => `/issue/${encodeURIComponent(key)}/form${id ? `/${id}` : ""}`;

/** Question type codes from the Forms REST API (FormQuestion.type). */
export const QUESTION_TYPES: Record<string, string> = {
  at: "Attachment", cc: "Cascading dropdown", cd: "Dropdown", cl: "Multiselect dropdown", cm: "Checkboxes", cs: "Radio buttons",
  ob: "Assets object", da: "Date", dt: "Date & Time", no: "Number", rt: "Paragraph", te: "Email", tl: "Long text",
  pg: "Paragraph (legacy)", ts: "Short text", tu: "URL", ti: "Time", um: "Multiple users", us: "Single user",
};

const CHOICE_TYPES = new Set(["cc", "cd", "cl", "cm", "cs"]);
const TEXT_TYPES = new Set(["ts", "tl", "te", "tu", "no", "pg"]);

/** Build one answer in the Forms API shape (FormAnswerRequest) from a question and a plain value. */
export function buildAnswer(question: { type: string; label?: string; choices?: Array<{ id: string; label: string }> }, value: unknown) {
  const t = question.type;
  const list = (v: unknown) => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]).map(String);
  if (TEXT_TYPES.has(t)) return { text: String(value ?? "") };
  if (t === "rt") return { adf: toAdf(String(value ?? "")) };
  if (t === "da") return { date: String(value) };
  if (t === "ti") return { time: String(value) };
  if (t === "dt") {
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(value));
    if (!m) throw new Error(`"${question.label}" needs a date and time like 2026-12-08T09:30`);
    return { date: m[1], time: m[2] };
  }
  if (CHOICE_TYPES.has(t)) {
    const choices = question.choices ?? [];
    return {
      choices: list(value).map((v) => {
        const hit = choices.find((c) => c.id === v) ?? choices.find((c) => c.label.toLowerCase() === v.toLowerCase());
        if (!hit) throw new Error(`"${v}" is not a choice of "${question.label}". Choices: ${choices.map((c) => `${c.label} (${c.id})`).join(", ")}`);
        return hit.id;
      }),
    };
  }
  if (t === "us" || t === "um") return { users: list(value) };
  throw new Error(`Questions of type ${QUESTION_TYPES[t] ?? t} ("${question.label}") cannot be answered through this tool`);
}

const FORMS_NOTE = "Uses the Jira Forms REST API on api.atlassian.com (needs Forms enabled on the site).";

export const formTools = [
  defineTool({
    name: "jira_list_forms",
    title: "List forms on issue",
    description: `List the forms (ProForma) attached to an issue with their submission and visibility state. ${FORMS_NOTE}`,
    toolset: "forms",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) => {
      const forms = await ctx.jira.forms<any[]>("GET", formPath(args.issue_key));
      return (forms ?? []).map((f: any) => ({
        id: f.id,
        name: f.name,
        submitted: f.submitted,
        locked: f.lock,
        internal: f.internal,
        updated: f.updated,
        templateId: f.formTemplate?.id,
      }));
    },
  }),

  defineTool({
    name: "jira_get_form",
    title: "Get form",
    description: `Get a form's questions (id, label, type, choices, linked Jira field, required) together with the current answers. ${FORMS_NOTE}`,
    toolset: "forms",
    access: "read",
    input: z.object({ issue_key: issueKey, form_id: formId, raw: z.boolean().default(false) }),
    handler: async (args, ctx) => {
      const form = await ctx.jira.forms<any>("GET", formPath(args.issue_key, args.form_id));
      if (args.raw) return form;
      const answers = form?.state?.answers ?? {};
      const questions = Object.entries(form?.design?.questions ?? {}).map(([id, q]: [string, any]) => ({
        id,
        label: q.label,
        type: QUESTION_TYPES[q.type] ? `${QUESTION_TYPES[q.type]} (${q.type})` : q.type,
        required: q.validation?.rq || undefined,
        jiraField: q.jiraField,
        choices: q.choices?.map((c: any) => ({ id: c.id, label: c.label })),
        answer: answers[id],
      }));
      return {
        id: form?.id ?? args.form_id,
        name: form?.design?.settings?.name,
        status: form?.state?.status,
        visibility: form?.state?.visibility,
        questions,
      };
    },
  }),

  defineTool({
    name: "jira_update_form_answers",
    title: "Update form answers",
    description:
      "Save answers on a form. Give each answer as question_id + value; the value is converted to the right shape from the question's type " +
      "(see jira_get_form): text/number/email/URL -> string, Paragraph -> Markdown, Date -> YYYY-MM-DD, Time -> HH:mm, Date & Time -> " +
      "YYYY-MM-DDTHH:mm, dropdowns/checkboxes/radios -> choice IDs or labels (array for multi), users -> account IDs. " +
      FORMS_NOTE,
    toolset: "forms",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      form_id: formId,
      answers: z.array(z.object({ question_id: z.string().min(1), value: z.any() })).min(1),
    }),
    handler: async (args, ctx) => {
      const form = await ctx.jira.forms<any>("GET", formPath(args.issue_key, args.form_id));
      const questions: Record<string, any> = form?.design?.questions ?? {};
      const answers: Record<string, unknown> = {};
      for (const a of args.answers) {
        const q = questions[a.question_id];
        if (!q) throw new Error(`Question ${a.question_id} is not on this form. Questions: ${Object.entries(questions).map(([id, x]: [string, any]) => `${id} "${x.label}"`).join(", ")}`);
        answers[a.question_id] = buildAnswer(q, a.value);
      }
      await ctx.jira.forms("PUT", formPath(args.issue_key, args.form_id), { answers });
      return { ok: true, updated: Object.keys(answers) };
    },
  }),

  defineTool({
    name: "jira_change_form_state",
    title: "Submit / reopen / change form visibility",
    description: `Submit a form, reopen a submitted form, or make it external (visible to customers) or internal. ${FORMS_NOTE}`,
    toolset: "forms",
    access: "write",
    input: z.object({ issue_key: issueKey, form_id: formId, action: z.enum(["submit", "reopen", "external", "internal"]) }),
    handler: async (args, ctx) => {
      const res = await ctx.jira.forms<any>("PUT", `${formPath(args.issue_key, args.form_id)}/action/${args.action}`);
      return { ok: true, action: args.action, ...(res && typeof res === "object" ? { state: res.status ?? res.state ?? res } : {}) };
    },
  }),

  defineTool({
    name: "jira_list_form_templates",
    title: "List form templates",
    description: `List the form templates available in a project. ${FORMS_NOTE}`,
    toolset: "forms",
    access: "read",
    input: z.object({ project_key: projectKey }),
    handler: async (args, ctx) => {
      const data = await ctx.jira.forms<any[]>("GET", `/project/${encodeURIComponent(args.project_key)}/form`);
      return (data ?? []).map((t: any) => ({ id: t.id, name: t.name, updated: t.updated }));
    },
  }),

  defineTool({
    name: "jira_add_form",
    title: "Add form to issue",
    description: `Attach a form to an issue from a template (see jira_list_form_templates). ${FORMS_NOTE}`,
    toolset: "forms",
    access: "write",
    input: z.object({ issue_key: issueKey, template_id: z.uuid() }),
    handler: async (args, ctx) => {
      const f = await ctx.jira.forms<any>("POST", formPath(args.issue_key), { formTemplate: { id: args.template_id } });
      return { id: f?.id, name: f?.name };
    },
  }),
];
