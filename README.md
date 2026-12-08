# jira-mcp-cloudflare-worker

**Self-hosted Jira MCP server** on Cloudflare Workers, authenticated with your own Atlassian API token.

A remote [MCP](https://modelcontextprotocol.io) server for **Jira Cloud** that runs on **Cloudflare Workers** and talks to the
[Jira Cloud REST API v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/) (plus the Jira Software Agile API
for boards and sprints) with an **Atlassian API token** (basic auth, `email:api_token`).

It does not go through the Atlassian Rovo MCP server, so it works on sites where the organization admin has not enabled
API-token access for Rovo MCP. Every call runs with the permissions of the token owner, exactly like calling the REST API yourself.

- **Stores no credentials.** Each MCP client sends its own `Authorization: Basic base64(email:api_token)` (the same format
  Atlassian's MCP server uses for API tokens) and the Worker calls Jira with exactly that. Knowing the Worker URL gives nothing
  without a valid Atlassian API token.
- **Any Jira Cloud site:** connect to `/mcp/<site>` for `https://<site>.atlassian.net`; only `*.atlassian.net` hosts are allowed.
- Single stateless endpoint (MCP Streamable HTTP, JSON responses, protocol versions `2025-11-25` back to `2024-11-05`)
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

Nothing secret is configured on the Worker, so deploying is just:

```bash
npm install
npx wrangler login
npm run deploy
```

Check it: `curl https://jira-mcp-cloudflare-worker.<your-subdomain>.workers.dev/health` returns `{"status":"ok"}`.

### Deploy from GitHub Actions

`.github/workflows/deploy.yml` deploys on manual dispatch. Add repository secrets `CLOUDFLARE_API_TOKEN`
(template "Edit Cloudflare Workers") and `CLOUDFLARE_ACCOUNT_ID`.

## Connect a client

1. Create an Atlassian API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. Build the credential: `printf '%s' 'you@example.com:YOUR_API_TOKEN' | base64`
3. Point the client at `https://jira-mcp-cloudflare-worker.<your-subdomain>.workers.dev/mcp/<site>`, where `<site>` is the part
   before `.atlassian.net`, and send the header `Authorization: Basic <base64 from step 2>`.

Claude Code:

```bash
claude mcp add --transport http jira https://jira-mcp-cloudflare-worker.<your-subdomain>.workers.dev/mcp/<site> --header "Authorization: Basic <base64>"
```

Composio (custom MCP with API-key auth) or any other client that stores a per-connection key: use the same URL and give the
`Basic <base64>` value as the key. `Bearer <base64>` and an `X-Api-Key: <base64>` header are accepted too.

On `initialize` the Worker checks the credentials against Jira (`/rest/api/3/myself`) and answers `401` if Jira rejects them,
so a wrong token shows up as an authentication error in the client.

## Configuration

All optional, set as plain variables in `wrangler.jsonc` or the Cloudflare dashboard:

| Name | Description |
| --- | --- |
| `JIRA_BASE_URL` | Fallback site for clients that connect to plain `/mcp`, e.g. `https://your-company.atlassian.net` |
| `READ_ONLY` | `"true"` to expose read tools only |
| `TOOLSETS` | `"all"` (default), a list such as `"core,comments,agile"`, or exclusions such as `"all,-jsm"` |
| `ALLOWED_EMAILS` | Who may use the server: emails or `@domain` suffixes, comma-separated. Empty = anyone with a valid token |
| `ALLOWED_SITES` | Jira sites allowed in `/mcp/<site>`, comma-separated site names. Empty = any `*.atlassian.net` site |

## Security notes

- The Worker keeps no tokens. Whoever holds an Atlassian API token can already call the Jira REST API directly; the Worker adds
  no access beyond that. Protect the token in your MCP client like any other credential and revoke it in your Atlassian account if leaked.
- Requests without credentials are refused before anything reaches Jira, and `/health` reveals nothing about the deployment.
- The site in the URL is limited to `*.atlassian.net`, so the Worker cannot be used to send credentials to another host.
- To keep other people from using your Worker (and its request quota) with their own Atlassian accounts, set `ALLOWED_EMAILS`
  and `ALLOWED_SITES`; such requests are refused with `403` before any call to Jira. Because Jira only accepts an API token
  together with its owner's email, allowing an email effectively allows only that account.
- To stop such requests before the Worker even runs, add a Cloudflare WAF custom rule on your hostname that blocks every path
  except `/mcp/<your-site>` and `/health`, and/or a rate-limiting rule.
- Check that using API tokens this way is allowed by your organization's policies.

## Develop

```bash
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
