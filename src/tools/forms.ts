import { z } from "zod";
import { defineTool, issueKey, projectKey } from "./define.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const formId = z.uuid().describe("Form ID (UUID) from jira_list_forms");
const formPath = (key: string, id?: string) => `/issue/${encodeURIComponent(key)}/form${id ? `/${id}` : ""}`;

const ANSWER_FIELD: Record<string, string> = {
  TEXT: "text",
  PARAGRAPH: "text",
  NUMBER: "number",
  DATE: "date",
  DATETIME: "date",
  TIME: "time",
  SELECT: "choices",
  MULTI_SELECT: "choices",
  CHECKBOX: "choices",
  RADIO: "choices",
  USER: "users",
  MULTI_USER: "users",
};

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
        type: q.type,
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
      "Save answers on a form. Each answer: question_id, type (TEXT, NUMBER, DATE, TIME, SELECT, MULTI_SELECT, CHECKBOX, USER, MULTI_USER) " +
      "and value (choice IDs for select types, account IDs for user types, YYYY-MM-DD for dates). DATETIME keeps only the date. " +
      FORMS_NOTE,
    toolset: "forms",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      form_id: formId,
      answers: z
        .array(
          z.object({
            question_id: z.string().min(1),
            type: z.enum(Object.keys(ANSWER_FIELD) as [string, ...string[]]),
            value: z.any(),
          }),
        )
        .min(1),
    }),
    handler: async (args, ctx) => {
      const answers: Record<string, unknown> = {};
      for (const a of args.answers) {
        const key = ANSWER_FIELD[a.type]!;
        let value = a.value;
        if ((key === "choices" || key === "users") && !Array.isArray(value)) value = value === undefined || value === null || value === "" ? [] : [value];
        answers[a.question_id] = { [key]: value };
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
