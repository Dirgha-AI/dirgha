# Discovery: finding every API library worth using

How this catalog was found, and how Tier 1 gets found. Counts below were
observed on 2026-12-06 and will drift; the method is the durable part.

## The sources, in order of trust

1. **Official MCP servers directory** — `VoltAgent/official-mcp-servers`
   (460+ servers published by the companies themselves). Highest trust: the
   vendor maintains the tool surface.
2. **Structured community catalogs** — `mcpHQ/awesome-mcp-servers`
   (machine-readable `data/servers.json`: category, provider, license,
   auth, install command) and `punkpeye/awesome-mcp-servers` (largest list,
   ~99k stars, lower curation). Use mcpHQ for ingestion, punkpeye for
   completeness checks.
3. **The MCP Registry** (`registry.modelcontextprotocol.io`) — the official
   discovery service; our own `io.github.Dirgha-AI/*` drafts belong here.
4. **Aggregator catalogs as inventories, not dependencies** — Nango's
   `providers.yaml` (~1,058 providers counted in-repo), Pipedream's
   `components/` registry (~3,400 app folders), Composio's toolkit index
   (2,155 listed). These prove which APIs exist and how auth works; we
   implement against the official APIs ourselves.
5. **GitHub search per provider** — official SDKs live under vendor orgs:
   `org:slackapi`, `org:stripe`, `org:octokit`, `org:makenotion`,
   `org:googleapis`. Recipes:
   - `gh search repos "topic:mcp-server <app>" --sort stars`
   - `gh search repos "org:<vendor> <app>" --sort stars`

## Scoring rubric (per candidate provider)

| Signal | Weight |
|---|---|
| Official MCP server exists and is maintained | strongest |
| Official SDK under the vendor's org, maintained in the last year | strong |
| OAuth2 with refresh, or API keys with per-user tokens | required for connections |
| REST or GraphQL with stable, documented endpoints | required for the generic executor |
| Aggregator coverage (Composio/Nango/Pipedream lists it) | proves demand, not quality |
| License of any code we would reuse | MIT/Apache only; source-available needs a decision |

## What Freebuff actually did (the pattern we match and improve)

Freebuff's integrations (PR `CodebuffAI/freebuff#735`, merged 2026-05-25)
are **server-side Composio managed auth**: one MCP endpoint, seven meta-tools,
credentials held by Composio. Verified from their public repo and Composio's
Connect docs. We adopt the meta-tool discovery shape and the breadth goal,
and replace the custody: credentials live in the customer's own gateway,
encrypted at rest, policy-gated, with signed receipts. Composio's May 2026
key-rotation incident is the cautionary tale for hosted custody.

Platform license reality check (read the LICENSE, not the README):

- Composio — SDK MIT, runtime closed (Enterprise self-host only)
- Arcade — `arcade-mcp` framework MIT, engine a closed binary
- Nango — Elastic License 2.0 (source-available, self-hostable)
- Pipedream — components source-available, platform hosted
- Merge Agent Handler — closed, ~$1000/mo Pro tier

## Tier 0 (shipped in `catalog/providers.json`)

The Freebuff/Cowork headline set: GitHub, Slack, Notion, Gmail, Google
Calendar, Google Drive, Linear, Sentry, Supabase, Vercel, Stripe, HubSpot,
PostHog, Resend, Outlook/Microsoft Graph. 15 providers, 51 tools at import.

## Tier 1 candidates (next, in dependency order)

- **Developer**: GitLab, Bitbucket, Jira, Confluence, PagerDuty, Datadog,
  Grafana, AWS, Google Cloud, Azure, Kubernetes, Docker Hub
- **CRM/sales**: Salesforce, Pipedrive, Close, Outreach
- **Communication**: Discord, Telegram, WhatsApp Business, Zoom, Teams
- **Productivity**: Sheets, Docs, Airtable, Asana, Trello, ClickUp, Dropbox, Box
- **Commerce/payments**: Shopify, WooCommerce, QuickBooks, Xero
- **Support**: Zendesk, Intercom, Freshdesk
- **AI providers**: OpenAI, Anthropic (direct API tools, no OAuth)

Each addition is: verify the official endpoints, add declarative tools to the
catalog, regenerate the matrix (`node scripts/discover.mjs --write`), and let
the test suite prove validation, search, and policy classes. New provider
quirks get a named hook in `gateway.mjs`, never a copied executor.
