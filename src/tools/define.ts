import { z } from "zod";
import type { JiraClient } from "../jira/client.js";

export interface ToolContext {
  jira: JiraClient;
  baseUrl: string;
  readOnly: boolean;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export const TOOLSETS = [
  "core", "comments", "worklogs", "links", "attachments", "agile", "projects", "analytics", "devinfo", "jsm", "forms", "raw",
] as const;
export type Toolset = (typeof TOOLSETS)[number];

export interface ToolDefinition<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  /** Group used by the TOOLSETS setting to enable or disable tools. */
  toolset: Toolset;
  /** "read" tools never change Jira data; "write" tools are hidden when READ_ONLY=true. */
  access: "read" | "write";
  input: S;
  annotations?: Omit<ToolAnnotations, "title" | "readOnlyHint">;
  handler: (args: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}

export function defineTool<S extends z.ZodObject>(def: ToolDefinition<S>): ToolDefinition<S> {
  return def;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob?: string; text?: string } };

const CONTENT = Symbol("mcp-content");

/** Return MCP content blocks directly (images, files) instead of a JSON text block. */
export function contentResult(blocks: ContentBlock[]): { [CONTENT]: true; blocks: ContentBlock[] } {
  return { [CONTENT]: true, blocks };
}

export function isContentResult(v: unknown): v is { blocks: ContentBlock[] } {
  return !!v && typeof v === "object" && CONTENT in v;
}

export function toolListing(def: ToolDefinition) {
  const schema = z.toJSONSchema(def.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: schema,
    annotations: {
      title: def.title,
      readOnlyHint: def.access === "read" && !def.annotations?.destructiveHint,
      openWorldHint: true,
      ...(def.access === "write" ? { destructiveHint: false } : {}),
      ...def.annotations,
    } satisfies ToolAnnotations,
  };
}

/* Shared schema pieces */

export const issueKey = z
  .string()
  .trim()
  .regex(/^([A-Z][A-Z0-9_]*-\d+|\d+)$/i, "Expected an issue key like PROJ-123 or a numeric issue ID")
  .describe("Issue key (e.g. PROJ-123) or numeric issue ID");

export const projectKey = z.string().trim().min(1).describe("Project key (e.g. PROJ) or numeric project ID");

export const richText = z
  .union([z.string(), z.looseObject({ type: z.literal("doc"), content: z.array(z.any()) })])
  .describe("Markdown text (converted to Atlassian Document Format) or a raw ADF document object");

export const accountId = z.string().trim().min(1).describe("Atlassian account ID (use jira_search_users to find it)");

export const issueKeys = (max: number) => z.array(issueKey).min(1).max(max).describe(`Issue keys (1-${max})`);

export const maxResults = (def: number, max = 100) => z.number().int().min(1).max(max).default(def).describe(`Page size (1-${max})`);
export const startAt = z.number().int().min(0).default(0).describe("Zero-based offset of the first result");
