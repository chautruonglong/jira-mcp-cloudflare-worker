# jira-mcp-worker

A remote [MCP](https://modelcontextprotocol.io) server for **Jira Cloud** that runs on **Cloudflare Workers** and talks to the
[Jira Cloud REST API v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/) (plus the Jira Software Agile API
for boards and sprints) with an **Atlassian API token** (basic auth, `email:api_token`).

It does not go through the Atlassian Rovo MCP server, so it works on sites where the organization admin has not enabled
API-token access for Rovo MCP. Every call runs with the permissions of the token owner, exactly like calling the REST API yourself.

- Single stateless endpoint: `POST /mcp` (MCP Streamable HTTP, JSON responses, protocol versions `2025-11-25` back to `2024-11-05`)
- No dependencies at runtime besides `zod`; no Durable Objects, KV or paid features
- Markdown in, Markdown out: descriptions and comments are converted to and from Atlassian Document Format (ADF)
- Compact responses: custom fields are labelled with their names, users/options/sprints flattened, noise fields dropped
- Retries `429` (honouring `Retry-After`) and `503` on reads; Jira error messages are passed back to the model
- `READ_ONLY=true` hides every tool that changes data

## Tools

| Area | Tools |
| --- | --- |
| Search | `jira_search_issues` (enhanced JQL search, `nextPageToken` paging), `jira_count_issues` |
| Issues | `jira_get_issue`, `jira_get_issue_changelog`, `jira_create_issue`, `jira_update_issue`, `jira_assign_issue` |
| Workflow | `jira_get_transitions`, `jira_transition_issue` (by transition id, name or target status) |
| Comments | `jira_get_comments`, `jira_add_comment`, `jira_update_comment` |
| Time | `jira_get_worklogs`, `jira_add_worklog` |
| Links & watchers | `jira_list_link_types`, `jira_link_issues`, `jira_get_watchers`, `jira_add_watcher` |
| Users | `jira_get_current_user`, `jira_search_users`, `jira_get_assignable_users` |
| Projects & fields | `jira_list_projects`, `jira_get_project`, `jira_get_create_metadata`, `jira_search_fields`, `jira_list_project_versions` |
| Agile | `jira_list_boards`, `jira_list_sprints`, `jira_get_sprint_issues`, `jira_move_issues_to_sprint` |
| Anything else | `jira_request` – any `/rest/api/3/...` or `/rest/agile/1.0/...` endpoint (GET only in read-only mode) |

Nothing deletes issues, comments or worklogs except an explicit `DELETE` through `jira_request`.

## Deploy

1. Create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. Set your site in `wrangler.jsonc` (`vars.JIRA_BASE_URL`, e.g. `https://your-company.atlassian.net`).
3. Install, set secrets, deploy:

```bash
npm install
npx wrangler login
npx wrangler secret put JIRA_EMAIL
npx wrangler secret put JIRA_API_TOKEN
openssl rand -hex 32 | npx wrangler secret put MCP_AUTH_TOKEN
npm run deploy
```

Keep the value you generated for `MCP_AUTH_TOKEN`; clients need it. (`wrangler secret put` before the first deploy creates the Worker.)

4. Check it: `curl https://jira-mcp-worker.<your-subdomain>.workers.dev/health` should return `"configured": true`.

### Deploy from GitHub Actions

`.github/workflows/deploy.yml` deploys on manual dispatch. Add repository secrets `CLOUDFLARE_API_TOKEN`
(template "Edit Cloudflare Workers") and `CLOUDFLARE_ACCOUNT_ID`. Worker secrets stay in Cloudflare and are not touched by deploys.

## Connect a client

Endpoint: `https://jira-mcp-worker.<your-subdomain>.workers.dev/mcp`
Auth header: `Authorization: Bearer <MCP_AUTH_TOKEN>` (or `X-Api-Key: <MCP_AUTH_TOKEN>`).

Claude Code:

```bash
claude mcp add --transport http jira https://jira-mcp-worker.<your-subdomain>.workers.dev/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

Clients that cannot send headers: set `ALLOW_QUERY_KEY` to `"true"` and use `.../mcp?key=<MCP_AUTH_TOKEN>`. The token then
appears in URLs and request logs, so prefer headers when possible.

## Configuration

| Name | Kind | Description |
| --- | --- | --- |
| `JIRA_BASE_URL` | var | `https://<site>.atlassian.net` |
| `JIRA_EMAIL` | secret | Email of the Atlassian account that owns the API token |
| `JIRA_API_TOKEN` | secret | Atlassian API token |
| `MCP_AUTH_TOKEN` | secret | Shared secret clients must present |
| `READ_ONLY` | var | `"true"` to expose read tools only |
| `ALLOW_QUERY_KEY` | var | `"true"` to also accept `?key=` |

## Security notes

- Anyone holding `MCP_AUTH_TOKEN` can act in Jira as the token owner. Treat it like the API token itself and rotate both if leaked.
- For an extra layer, put the Worker behind Cloudflare Access with a service token and have the client send the
  `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers.
- Check that using API tokens this way is allowed by your organization's policies.

## Develop

```bash
cp .dev.vars.example .dev.vars
npm run dev
npm run check
```

`npm run check` runs the TypeScript check, the unit tests (mocked Jira) and a `wrangler deploy --dry-run` build.

## Layout

```
src/index.ts          HTTP entry: routing, auth, MCP Streamable HTTP transport
src/mcp/server.ts     JSON-RPC / MCP method handling, tool dispatch and validation
src/jira/client.ts    Jira REST client: basic auth, retries, error parsing
src/jira/adf.ts       Markdown <-> Atlassian Document Format
src/jira/format.ts    Compact views of issues, comments, changelogs, worklogs
src/tools/*.ts        Tool definitions (zod schemas -> JSON Schema)
test/                 Vitest suites
```
