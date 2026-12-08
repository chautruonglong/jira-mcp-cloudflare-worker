export interface Env {
  JIRA_BASE_URL: string;
  JIRA_EMAIL: string;
  JIRA_API_TOKEN: string;
  MCP_AUTH_TOKEN: string;
  READ_ONLY?: string;
  ALLOW_QUERY_KEY?: string;
  TOOLSETS?: string;
}

export interface Config {
  jiraBaseUrl: string;
  jiraEmail: string;
  jiraApiToken: string;
  mcpAuthToken: string;
  readOnly: boolean;
  allowQueryKey: boolean;
  toolsets: Set<Toolset>;
}

import { parseToolsets } from "./tools/index.js";
import type { Toolset } from "./tools/define.js";

const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test((v ?? "").trim());

export function loadConfig(env: Env): { config?: Config; missing: string[] } {
  const missing: string[] = [];
  const baseUrl = (env.JIRA_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!baseUrl || baseUrl.includes("your-site")) missing.push("JIRA_BASE_URL");
  else if (!/^https:\/\/[^/]+$/.test(baseUrl)) missing.push("JIRA_BASE_URL (must look like https://<site>.atlassian.net)");
  if (!env.JIRA_EMAIL) missing.push("JIRA_EMAIL");
  if (!env.JIRA_API_TOKEN) missing.push("JIRA_API_TOKEN");
  if (!env.MCP_AUTH_TOKEN) missing.push("MCP_AUTH_TOKEN");
  let toolsets: Set<Toolset> | undefined;
  try {
    toolsets = parseToolsets(env.TOOLSETS);
  } catch (e) {
    missing.push(e instanceof Error ? e.message : String(e));
  }
  if (missing.length || !toolsets) return { missing };
  return {
    missing,
    config: {
      jiraBaseUrl: baseUrl,
      jiraEmail: env.JIRA_EMAIL.trim(),
      jiraApiToken: env.JIRA_API_TOKEN.trim(),
      mcpAuthToken: env.MCP_AUTH_TOKEN.trim(),
      readOnly: truthy(env.READ_ONLY),
      allowQueryKey: truthy(env.ALLOW_QUERY_KEY),
      toolsets,
    },
  };
}
