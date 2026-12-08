# jira-mcp-cloudflare-worker

**Self-hosted Jira MCP server** on Cloudflare Workers, authenticated with your own Atlassian API token.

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

87 tools in 12 toolsets. `*` = changes data (hidden when `READ_ONLY=true`); delete tools are marked destructive so clients ask before running them.

| Toolset | Tools |
| --- | --- |
| `core` (16) | `jira_search_issues` (enhanced JQL search, `nextPageToken` paging), `jira_count_issues`, `jira_get_issue`, `jira_get_issue_changelog`, `jira_create_issue*`, `jira_create_issues_bulk*`, `jira_update_issue*`, `jira_assign_issue*`, `jira_delete_issue*`, `jira_move_issues_to_project*`, `jira_get_bulk_task`, `jira_get_transitions`, `jira_transition_issue*`, `jira_get_current_user`, `jira_search_users`, `jira_get_assignable_users` |
| `comments` (4) | `jira_get_comments`, `jira_add_comment*`, `jira_update_comment*`, `jira_delete_comment*` |
| `worklogs` (4) | `jira_get_worklogs`, `jira_add_worklog*`, `jira_update_worklog*`, `jira_delete_worklog*` |
| `links` (9) | `jira_list_link_types`, `jira_link_issues*`, `jira_delete_issue_link*`, `jira_get_remote_links`, `jira_add_remote_link*`, `jira_delete_remote_link*`, `jira_get_watchers`, `jira_add_watcher*`, `jira_remove_watcher*` |
| `attachments` (5) | `jira_list_attachments`, `jira_get_attachment` (images as images, text files as text, others as binary), `jira_get_issue_images`, `jira_add_attachment*`, `jira_delete_attachment*` |
| `projects` (14) | `jira_list_projects`, `jira_get_project`, `jira_get_create_metadata`, `jira_search_fields`, `jira_get_field_options`, `jira_list_project_statuses`, `jira_list_priorities`, `jira_list_labels`, `jira_search_filters`, `jira_list_project_components`, `jira_create_component*`, `jira_list_project_versions`, `jira_create_version*`, `jira_update_version*` |
| `agile` (10) | `jira_list_boards`, `jira_get_board_issues`, `jira_get_board_backlog`, `jira_list_sprints`, `jira_get_sprint_issues`, `jira_create_sprint*`, `jira_update_sprint*` (also start/close), `jira_move_issues_to_sprint*`, `jira_move_issues_to_backlog*`, `jira_rank_issues*` |
| `analytics` (4) | `jira_get_changelogs_bulk`, `jira_get_time_in_status`, `jira_get_issue_hierarchy` (epic → stories → subtasks), `jira_get_dependencies` (cross-project links) |
| `devinfo` (1) | `jira_get_development_info` (PRs, branches, commits from GitHub/Bitbucket/GitLab/Azure DevOps integrations) |
| `jsm` (13) | `jira_jsm_list_service_desks`, `jira_jsm_list_queues`, `jira_jsm_get_queue_issues`, `jira_jsm_list_request_types`, `jira_jsm_get_request_type_fields`, `jira_jsm_create_request*`, `jira_jsm_get_request`, `jira_jsm_get_sla`, `jira_jsm_get_comments`, `jira_jsm_add_comment*` (public or internal), `jira_jsm_add_participants*`, `jira_jsm_get_approvals`, `jira_jsm_answer_approval*` |
| `forms` (6) | `jira_list_forms`, `jira_get_form`, `jira_update_form_answers*`, `jira_change_form_state*` (submit/reopen/external/internal), `jira_list_form_templates`, `jira_add_form*` |
| `raw` (1) | `jira_request` – any `/rest/api/3/`, `/rest/agile/1.0/`, `/rest/servicedeskapi/` or `/rest/dev-status/1.0/` endpoint (GET only in read-only mode) |

The full tool list is about 68 KB of schema. If your client is tight on context, expose only what you use with `TOOLSETS`,
e.g. `"core,comments,agile"` or `"all,-jsm,-forms"`.

Every tool's requests (path, method, query parameters and enum values, JSON body keys) and the response fields it reads were checked
against Atlassian's published OpenAPI specs for Jira platform v3, Jira Software, Jira Service Management and Forms.

Notes on less standard APIs:

- **Forms** use the Jira Forms REST API on `api.atlassian.com`; the site's cloud ID is looked up from `/_edge/tenant_info`.
  `jira_update_form_answers` reads the form first and converts each value to the shape its question type needs (choice labels to IDs, date & time split, Markdown to ADF).
- **Development info** uses Jira's `dev-status` API, which powers the Development panel but is not part of the documented REST v3.
- **JSM** tools need Jira Service Management and agent access on the desks you query.
- **`jira_get_field_options`** without `project_key` + `issue_type` reads field contexts, which needs Jira admin.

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

4. Check it: `curl https://jira-mcp-cloudflare-worker.<your-subdomain>.workers.dev/health` should return `"configured": true`.

### Deploy from GitHub Actions

`.github/workflows/deploy.yml` deploys on manual dispatch. Add repository secrets `CLOUDFLARE_API_TOKEN`
(template "Edit Cloudflare Workers") and `CLOUDFLARE_ACCOUNT_ID`. Worker secrets stay in Cloudflare and are not touched by deploys.

## Connect a client

Endpoint: `https://jira-mcp-cloudflare-worker.<your-subdomain>.workers.dev/mcp`
Auth header: `Authorization: Bearer <MCP_AUTH_TOKEN>` (or `X-Api-Key: <MCP_AUTH_TOKEN>`).

Claude Code:

```bash
claude mcp add --transport http jira https://jira-mcp-cloudflare-worker.<your-subdomain>.workers.dev/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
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
| `TOOLSETS` | var | `"all"` (default), a list such as `"core,comments,agile"`, or exclusions such as `"all,-jsm"` |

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
src/tools/*.ts        Tool definitions per toolset (zod schemas -> JSON Schema)
test/                 Vitest suites
```
