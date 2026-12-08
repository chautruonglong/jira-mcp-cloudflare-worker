import type { ToolDefinition } from "./define.js";
import { agileTools } from "./agile.js";
import { commentTools, linkTools, worklogTools } from "./collaboration.js";
import { projectTools, userTools } from "./directory.js";
import { issueTools } from "./issues.js";
import { rawTools } from "./raw.js";
import { searchTools } from "./search.js";
import { workflowTools } from "./workflow.js";

export const ALL_TOOLS: ToolDefinition[] = [
  ...userTools,
  ...searchTools,
  ...issueTools,
  ...commentTools,
  ...workflowTools,
  ...worklogTools,
  ...linkTools,
  ...projectTools,
  ...agileTools,
  ...rawTools,
] as unknown as ToolDefinition[];

export function availableTools(readOnly: boolean): ToolDefinition[] {
  return readOnly ? ALL_TOOLS.filter((t) => t.access === "read") : ALL_TOOLS;
}
