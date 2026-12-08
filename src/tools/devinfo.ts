import { z } from "zod";
import { issuePath } from "../jira/client.js";
import { defineTool, issueKey } from "./define.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const DATA_TYPES = ["pullrequest", "branch", "repository"] as const;

export const devinfoTools = [
  defineTool({
    name: "jira_get_development_info",
    title: "Get development info",
    description:
      "Pull requests, branches and commits linked to an issue from GitHub, Bitbucket, GitLab or Azure DevOps integrations " +
      "(the Development panel). Uses Jira's dev-status API.",
    toolset: "devinfo",
    access: "read",
    input: z.object({
      issue_key: issueKey,
      include: z.array(z.enum(DATA_TYPES)).default(["pullrequest", "branch", "repository"]).describe("repository = commits"),
    }),
    handler: async (args, ctx) => {
      const issue = await ctx.jira.get<{ id: string; key: string }>(issuePath(args.issue_key), { fields: "summary" });
      const summary = await ctx.jira.get<any>("/rest/dev-status/1.0/issue/summary", { issueId: issue.id });
      const s = summary?.summary ?? {};
      const counts = Object.fromEntries(
        Object.entries(s).map(([type, v]: [string, any]) => [type, { count: v?.overall?.count ?? 0, state: v?.overall?.state ?? undefined }]),
      );

      const pullRequests: any[] = [];
      const branches: any[] = [];
      const commits: any[] = [];
      for (const dataType of args.include) {
        const instances = Object.keys(s[dataType]?.byInstanceType ?? {});
        for (const applicationType of instances) {
          const detail = await ctx.jira.get<any>("/rest/dev-status/1.0/issue/detail", { issueId: issue.id, applicationType, dataType });
          for (const d of detail?.detail ?? []) {
            for (const pr of d.pullRequests ?? []) {
              pullRequests.push({
                id: pr.id,
                title: pr.name,
                status: pr.status,
                url: pr.url,
                author: pr.author?.name,
                source: pr.source?.branch,
                destination: pr.destination?.branch,
                repository: pr.repositoryName,
                reviewers: (pr.reviewers ?? []).map((r: any) => (r.approved ? `${r.name} (approved)` : r.name)),
                lastUpdate: pr.lastUpdate,
                tool: applicationType,
              });
            }
            for (const b of d.branches ?? []) {
              branches.push({ name: b.name, url: b.url, repository: b.repository?.name, lastCommit: b.lastCommit?.displayId, tool: applicationType });
            }
            for (const repo of d.repositories ?? []) {
              for (const c of repo.commits ?? []) {
                commits.push({
                  id: c.displayId ?? c.id,
                  message: String(c.message ?? "").split("\n")[0],
                  author: c.author?.name,
                  date: c.authorTimestamp,
                  url: c.url,
                  repository: repo.name,
                  tool: applicationType,
                });
              }
            }
          }
        }
      }
      return { key: issue.key, counts, pullRequests, branches, commits };
    },
  }),
];
