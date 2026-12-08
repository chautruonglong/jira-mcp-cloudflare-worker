import { z } from "zod";
import { defineTool } from "./define.js";

export const rawTools = [
  defineTool({
    name: "jira_request",
    title: "Call Jira REST API",
    description:
      "Escape hatch for anything the other tools don't cover: call any Jira Cloud REST endpoint under /rest/api/3/, /rest/agile/1.0/, /rest/servicedeskapi/ or /rest/dev-status/1.0/ " +
      "(see https://developer.atlassian.com/cloud/jira/platform/rest/v3/). Rich-text fields in bodies must be ADF. " +
      "When the server runs in read-only mode only GET is allowed.",
    toolset: "raw",
    access: "read",
    annotations: { destructiveHint: true },
    input: z.object({
      method: z.enum(["GET", "POST", "PUT", "DELETE"]),
      path: z
        .string()
        .regex(/^\/rest\/(api\/3|agile\/1\.0|servicedeskapi|dev-status\/1\.0)\//, "Path must start with /rest/api/3/, /rest/agile/1.0/, /rest/servicedeskapi/ or /rest/dev-status/1.0/")
        .describe("e.g. /rest/api/3/issue/PROJ-1/remotelink"),
      query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      body: z.any().optional(),
    }),
    handler: async (args, ctx) => {
      if (ctx.readOnly && args.method !== "GET") throw new Error("Server is in read-only mode; only GET requests are allowed");
      return ctx.jira.request(args.method, args.path, { query: args.query, body: args.body });
    },
  }),
];
