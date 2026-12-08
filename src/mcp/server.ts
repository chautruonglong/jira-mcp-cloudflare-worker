import { z } from "zod";
import { JiraApiError } from "../jira/client.js";
import type { ToolContext, ToolDefinition } from "../tools/define.js";
import { isContentResult, toolListing } from "../tools/define.js";

export const SERVER_INFO = { name: "jira-mcp-cloudflare-worker", title: "Jira (API token)", version: "2.0.0" };
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = [
  "Tools for one Jira Cloud site via REST API v3, acting as the owner of the configured API token.",
  "Find issues with jira_search_issues (JQL; currentUser() = token owner) and read one with jira_get_issue.",
  "Rich text (descriptions, comments) is written as Markdown and returned as Markdown.",
  "Look up IDs before writing: jira_search_users for accountIds, jira_search_fields for custom field IDs,",
  "jira_get_create_metadata for required fields, jira_get_transitions for workflow moves.",
].join(" ");

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const RpcError = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
} as const;

const ok = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
const fail = (id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
});

export class McpServer {
  private readonly tools: Map<string, ToolDefinition>;

  constructor(
    tools: ToolDefinition[],
    private readonly makeContext: () => ToolContext,
  ) {
    this.tools = new Map(tools.map((t) => [t.name, t]));
  }

  /** Returns a response for requests, or null for notifications and client responses. */
  async handle(message: unknown): Promise<JsonRpcResponse | null> {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return fail(null, RpcError.INVALID_REQUEST, "Invalid Request");
    }
    const msg = message as Partial<JsonRpcRequest> & { result?: unknown; error?: unknown };
    if (msg.method === undefined && ("result" in msg || "error" in msg)) return null;
    const id = msg.id ?? null;
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(id, RpcError.INVALID_REQUEST, "Invalid Request");
    if (msg.id === undefined) return null;

    try {
      switch (msg.method) {
        case "initialize":
          return ok(id, this.initialize(msg.params));
        case "ping":
          return ok(id, {});
        case "tools/list":
          return ok(id, { tools: [...this.tools.values()].map(toolListing) });
        case "tools/call":
          return await this.callTool(id, msg.params);
        case "resources/list":
          return ok(id, { resources: [] });
        case "resources/templates/list":
          return ok(id, { resourceTemplates: [] });
        case "prompts/list":
          return ok(id, { prompts: [] });
        case "logging/setLevel":
          return ok(id, {});
        default:
          return fail(id, RpcError.METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      return fail(id, RpcError.INTERNAL, e instanceof Error ? e.message : String(e));
    }
  }

  private initialize(params: Record<string, unknown> | undefined) {
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : undefined;
    const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    };
  }

  private async callTool(id: JsonRpcId, params: Record<string, unknown> | undefined): Promise<JsonRpcResponse> {
    const name = params?.name;
    if (typeof name !== "string") return fail(id, RpcError.INVALID_PARAMS, "params.name is required");
    const tool = this.tools.get(name);
    if (!tool) return fail(id, RpcError.INVALID_PARAMS, `Unknown tool: ${name}`);

    const parsed = tool.input.safeParse(params?.arguments ?? {});
    if (!parsed.success) {
      return ok(id, toolError(`Invalid arguments for ${name}:\n${z.prettifyError(parsed.error)}`));
    }

    const ctx = this.makeContext();
    if (tool.access === "write" && ctx.readOnly) return ok(id, toolError(`${name} is disabled because the server runs in read-only mode`));

    try {
      const result = await tool.handler(parsed.data, ctx);
      if (isContentResult(result)) return ok(id, { content: result.blocks, isError: false });
      const text = typeof result === "string" ? result : JSON.stringify(result ?? { ok: true }, null, 2);
      return ok(id, { content: [{ type: "text", text }], isError: false });
    } catch (e) {
      if (e instanceof JiraApiError) return ok(id, toolError(e.message));
      return ok(id, toolError(e instanceof Error ? e.message : String(e)));
    }
  }
}

function toolError(text: string) {
  return { content: [{ type: "text", text }], isError: true };
}
