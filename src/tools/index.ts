import { TOOLSETS, type Toolset, type ToolDefinition } from "./define.js";
import { agileTools } from "./agile.js";
import { analyticsTools } from "./analytics.js";
import { attachmentTools } from "./attachments.js";
import { commentTools, linkTools, worklogTools } from "./collaboration.js";
import { devinfoTools } from "./devinfo.js";
import { projectTools, userTools } from "./directory.js";
import { formTools } from "./forms.js";
import { issueTools } from "./issues.js";
import { jsmTools } from "./jsm.js";
import { rawTools } from "./raw.js";
import { searchTools } from "./search.js";
import { workflowTools } from "./workflow.js";

export const ALL_TOOLS: ToolDefinition[] = [
  ...userTools,
  ...searchTools,
  ...issueTools,
  ...workflowTools,
  ...commentTools,
  ...worklogTools,
  ...linkTools,
  ...attachmentTools,
  ...projectTools,
  ...agileTools,
  ...analyticsTools,
  ...devinfoTools,
  ...jsmTools,
  ...formTools,
  ...rawTools,
] as unknown as ToolDefinition[];

/** Parse TOOLSETS ("all", or a comma list like "core,comments,agile", "-jsm,-forms" to exclude). */
export function parseToolsets(value: string | undefined): Set<Toolset> {
  const items = (value ?? "all")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const valid = new Set<string>(TOOLSETS);
  const includes = items.filter((i) => !i.startsWith("-"));
  const excludes = items.filter((i) => i.startsWith("-")).map((i) => i.slice(1));
  const unknown = [...includes, ...excludes].filter((i) => i !== "all" && !valid.has(i));
  if (unknown.length) throw new Error(`Unknown toolset(s) in TOOLSETS: ${unknown.join(", ")}. Valid: all, ${TOOLSETS.join(", ")}`);
  const base = !includes.length || includes.includes("all") ? [...TOOLSETS] : (includes as Toolset[]);
  return new Set(base.filter((t) => !excludes.includes(t)));
}

export function availableTools(opts: { readOnly: boolean; toolsets: Set<Toolset> }): ToolDefinition[] {
  return ALL_TOOLS.filter((t) => opts.toolsets.has(t.toolset) && (!opts.readOnly || t.access === "read"));
}
