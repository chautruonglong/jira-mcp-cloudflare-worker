import { z } from "zod";
import { toAdf } from "../jira/adf.js";
import { issuePath } from "../jira/client.js";
import { browseUrl } from "../jira/format.js";
import { defineTool, issueKey, richText, type ToolContext } from "./define.js";

interface Transition {
  id: string;
  name: string;
  hasScreen?: boolean;
  isConditional?: boolean;
  to?: { name?: string; statusCategory?: { name?: string } };
  fields?: Record<string, { required?: boolean; name?: string; allowedValues?: Array<{ name?: string; value?: string; id?: string }> }>;
}

async function getTransitions(ctx: ToolContext, key: string): Promise<Transition[]> {
  const data = await ctx.jira.get<{ transitions?: Transition[] }>(issuePath(key, "/transitions"), { expand: "transitions.fields" });
  return data.transitions ?? [];
}

export const workflowTools = [
  defineTool({
    name: "jira_get_transitions",
    title: "Get transitions",
    description: "List the workflow transitions the token owner can perform on an issue right now, with target status and required fields.",
    toolset: "core",
    access: "read",
    input: z.object({ issue_key: issueKey }),
    handler: async (args, ctx) =>
      (await getTransitions(ctx, args.issue_key)).map((t) => {
        const required = Object.entries(t.fields ?? {})
          .filter(([, f]) => f.required)
          .map(([id, f]) => ({
            id,
            name: f.name,
            allowedValues: f.allowedValues?.slice(0, 25).map((v) => v.name ?? v.value ?? v.id),
          }));
        return {
          id: t.id,
          name: t.name,
          to: t.to?.name,
          toCategory: t.to?.statusCategory?.name,
          ...(required.length ? { requiredFields: required } : {}),
        };
      }),
  }),

  defineTool({
    name: "jira_transition_issue",
    title: "Transition issue",
    description:
      "Move an issue through its workflow. `transition` can be a transition ID, a transition name, or the target status name " +
      "(case-insensitive). Optionally set a resolution, extra fields required by the transition screen, and a comment.",
    toolset: "core",
    access: "write",
    input: z.object({
      issue_key: issueKey,
      transition: z.string().trim().min(1).describe('Transition ID, transition name, or target status name (e.g. "In Progress", "Done")'),
      comment: richText.optional(),
      resolution: z.string().optional().describe("Resolution name, e.g. Done, Won't Do"),
      fields: z.record(z.string(), z.any()).optional().describe("Raw fields required by the transition screen"),
    }),
    handler: async (args, ctx) => {
      const transitions = await getTransitions(ctx, args.issue_key);
      const want = args.transition.toLowerCase();
      const match =
        transitions.find((t) => t.id === args.transition) ??
        transitions.find((t) => t.name.toLowerCase() === want) ??
        transitions.find((t) => t.to?.name?.toLowerCase() === want);
      if (!match) {
        const available = transitions.map((t) => `"${t.name}" -> ${t.to?.name} (id ${t.id})`).join("; ") || "none";
        throw new Error(`No transition matching "${args.transition}" on ${args.issue_key}. Available: ${available}`);
      }
      const fields = { ...(args.fields ?? {}), ...(args.resolution ? { resolution: { name: args.resolution } } : {}) };
      await ctx.jira.post(issuePath(args.issue_key, "/transitions"), {
        transition: { id: match.id },
        ...(Object.keys(fields).length ? { fields } : {}),
        ...(args.comment !== undefined ? { update: { comment: [{ add: { body: toAdf(args.comment) } }] } } : {}),
      });
      return { ok: true, key: args.issue_key, transition: match.name, newStatus: match.to?.name, url: browseUrl(ctx.baseUrl, args.issue_key) };
    },
  }),
];
