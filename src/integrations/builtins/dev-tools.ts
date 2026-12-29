// Developer services a token reaches: code hosting, issue tracking, errors,
// hosting and infrastructure. Each declares where its token goes (`auth`) and
// the one read that proves it works (`check`); declarations.test.ts pins both.
import type { IntegrationDeclaration } from "../types.js";

const builtin = { enabled: true, installed: false, builtin: true } as const;

export const gitlabIntegration: IntegrationDeclaration = {
  id: "gitlab",
  name: "GitLab",
  icon: "🦊",
  description: "Projects, issues and merge requests on GitLab.com, with the access your token grants",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. Open gitlab.com/-/user_settings/personal_access_tokens\n2. Under Generate token choose Legacy token (a Fine-grained token has no scopes to select in the steps below)\n3. Set Token name to Local Agent X and pick an Expiration date\n4. Scopes: to let the agent read, select: read_api\n5. To let it also open issues and merge requests, instead of read_api select: api\n6. Generate token, copy it (glpat-...) and paste it below",
  baseUrl: "https://gitlab.com/api/v4",
  moneyWrites: "none",
  docsUrl: "https://docs.gitlab.com/api/rest/",
  credentials: [{ name: "GITLAB_TOKEN", description: "Personal access token (glpat-...)" }],
  endpoints: [
    { name: "List Projects", method: "GET", path: "/projects", description: "With ?membership=true, the projects you are a member of; without it, every project on GitLab.com the token can see, public ones included", params: { membership: { type: "boolean", description: "true for only the projects you are a member of" }, search: { type: "string", description: "Filter by name" } } },
    { name: "List Issues", method: "GET", path: "/projects/{id}/issues", description: "A project's issues (id: the numeric ID or the URL-encoded path)", params: { state: { type: "string", description: "opened, closed, all" } } },
    { name: "Create Issue", method: "POST", path: "/projects/{id}/issues", description: "Open an issue", params: { title: { type: "string", required: true, description: "Issue title" }, description: { type: "string", description: "Body (markdown)" } } },
    { name: "List Merge Requests", method: "GET", path: "/projects/{id}/merge_requests", description: "A project's merge requests", params: { state: { type: "string", description: "opened, merged, closed, all" } } },
    { name: "Get User", method: "GET", path: "/user", description: "The token's own user" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{GITLAB_TOKEN}}" },
  check: { path: "/user" },
  ...builtin,
};

export const linearIntegration: IntegrationDeclaration = {
  id: "linear",
  name: "Linear",
  icon: "📐",
  description: "Issues, projects and cycles in Linear, through its GraphQL API",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. In Linear open Settings → Account → Security & access\n2. Under Personal API keys, create a key named Local Agent X, with read access only if the agent should only read\n3. Copy it (lin_api_...) and paste it below",
  baseUrl: "https://api.linear.app",
  moneyWrites: "none",
  docsUrl: "https://linear.app/developers/graphql",
  credentials: [{ name: "LINEAR_API_KEY", description: "Personal API key (lin_api_...)" }],
  endpoints: [
    { name: "GraphQL", method: "POST", path: "/graphql", description: "Run a GraphQL query or mutation, sent as {\"query\": \"...\"}; e.g. { issues(first: 20) { nodes { identifier title state { name } } } }", params: { query: { type: "string", required: true, description: "GraphQL query" }, variables: { type: "object", description: "Query variables" } } },
  ],
  headers: {},
  // Linear takes a personal API key bare, with no "Bearer".
  auth: { type: "header", header: "Authorization", value: "{{LINEAR_API_KEY}}" },
  check: { path: "/graphql", body: "{\"query\":\"{ viewer { id } }\"}", okField: "data" },
  ...builtin,
};

export const atlassianIntegration: IntegrationDeclaration = {
  id: "atlassian",
  name: "Jira & Confluence",
  icon: "🧭",
  description: "Jira issues and Confluence pages on your Atlassian Cloud site",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. Open id.atlassian.com/manage-profile/security/api-tokens\n2. Choose Create API token (not the one with scopes), name it Local Agent X and pick an expiry\n3. Copy the token and paste it below, with the email you sign in to Atlassian with\n4. Your site is the part before .atlassian.net in your Jira address: yourteam for yourteam.atlassian.net\n\nThe agent can do what your Atlassian account can do.",
  baseUrl: "https://{{ATLASSIAN_SITE}}.atlassian.net",
  moneyWrites: "none",
  docsUrl: "https://developer.atlassian.com/cloud/jira/platform/rest/v3/",
  credentials: [
    { name: "ATLASSIAN_API_TOKEN", description: "API token" },
    { name: "ATLASSIAN_EMAIL", description: "The email you sign in to Atlassian with" },
    { name: "ATLASSIAN_SITE", secret: false, description: "Your site: the part before .atlassian.net" },
  ],
  site: { name: "ATLASSIAN_SITE", pattern: "[a-zA-Z0-9][a-zA-Z0-9-]{0,62}" },
  endpoints: [
    { name: "Search Issues", method: "GET", path: "/rest/api/3/search/jql", description: "Find Jira issues with JQL: send ?jql=...&fields=..., URL-encoded, e.g. ?jql=assignee=currentUser()&fields=summary,status,assignee. jql must restrict the search, not only order it; without fields the result holds only issue IDs", params: { jql: { type: "string", required: true, description: "e.g. assignee = currentUser() AND resolution = Unresolved" }, fields: { type: "string", description: "Comma-separated, e.g. summary,status,assignee; without it the result holds only issue IDs" }, maxResults: { type: "number", description: "Max results" } } },
    { name: "Get Issue", method: "GET", path: "/rest/api/3/issue/{issueIdOrKey}", description: "One Jira issue" },
    { name: "Create Issue", method: "POST", path: "/rest/api/3/issue", description: "Create a Jira issue", params: { fields: { type: "object", required: true, description: "{ project: { key }, summary, issuetype: { name: \"Task\" } }" } } },
    { name: "Comment on Issue", method: "POST", path: "/rest/api/3/issue/{issueIdOrKey}/comment", description: "Add a comment (an Atlassian Document Format body)", params: { body: { type: "object", required: true, description: "ADF document" } } },
    { name: "List Spaces", method: "GET", path: "/wiki/api/v2/spaces", description: "Confluence spaces" },
    { name: "List Pages", method: "GET", path: "/wiki/api/v2/pages", description: "Confluence pages", params: { "space-id": { type: "string", description: "Only this space's pages" }, title: { type: "string", description: "Filter by title" } } },
    { name: "Get Page", method: "GET", path: "/wiki/api/v2/pages/{id}", description: "One Confluence page, with its text when you send ?body-format=storage; without it the result has no page text", params: { "body-format": { type: "string", description: "storage or atlas_doc_format; without it the result has no page text" } } },
  ],
  headers: { Accept: "application/json" },
  auth: { type: "basic", username: "ATLASSIAN_EMAIL", password: "ATLASSIAN_API_TOKEN", encoded: "ATLASSIAN_BASIC_AUTH" },
  check: { path: "/rest/api/3/myself" },
  ...builtin,
};

export const sentryIntegration: IntegrationDeclaration = {
  id: "sentry",
  name: "Sentry",
  icon: "🐛",
  description: "Errors and issues from your Sentry projects",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. In Sentry open Settings → Account → Personal Tokens (sentry.io/settings/account/api/auth-tokens/)\n2. Create New Token with scopes org:read, project:read and event:read (add event:write if the agent should resolve issues)\n3. Copy it and paste it below\n\nAn organization on Sentry's EU region (de.sentry.io) isn't covered yet.",
  baseUrl: "https://sentry.io/api/0",
  moneyWrites: "none",
  docsUrl: "https://docs.sentry.io/api/",
  credentials: [{ name: "SENTRY_AUTH_TOKEN", description: "Personal token" }],
  endpoints: [
    { name: "List Organizations", method: "GET", path: "/organizations/", description: "Organizations the token can see" },
    { name: "List Projects", method: "GET", path: "/organizations/{organization_slug}/projects/", description: "An organization's projects" },
    { name: "List Issues", method: "GET", path: "/organizations/{organization_slug}/issues/", description: "An organization's issues", params: { query: { type: "string", description: "Search, e.g. is:unresolved" }, statsPeriod: { type: "string", description: "e.g. 24h, 14d" } } },
    { name: "List Issue Events", method: "GET", path: "/organizations/{organization_slug}/issues/{issue_id}/events/", description: "An issue's events; full=true adds each one's stack trace", params: { full: { type: "boolean", description: "true for the whole event with its stack trace, at most 10 a page" } } },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{SENTRY_AUTH_TOKEN}}" },
  check: { path: "/organizations/" },
  ...builtin,
};

export const vercelIntegration: IntegrationDeclaration = {
  id: "vercel",
  name: "Vercel",
  icon: "▲",
  description: "Projects and deployments on Vercel",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. Open vercel.com/account/settings/tokens\n2. Create a token named Local Agent X, scoped to your account or a team, with an expiry\n3. Copy it and paste it below",
  baseUrl: "https://api.vercel.com",
  moneyWrites: ["POST /*/registrar/**", "POST /*/domains/buy", "POST /*/billing/buy", "POST /*/storage/stores/integration/direct"],
  docsUrl: "https://vercel.com/docs/rest-api",
  credentials: [{ name: "VERCEL_TOKEN", description: "Access token" }],
  endpoints: [
    { name: "List Projects", method: "GET", path: "/v9/projects", description: "Your projects", params: { teamId: { type: "string", description: "A team's projects instead of yours" } } },
    { name: "List Deployments", method: "GET", path: "/v6/deployments", description: "Recent deployments", params: { projectId: { type: "string", description: "Only this project's" }, limit: { type: "number", description: "Max results" }, teamId: { type: "string", description: "Team ID" } } },
    { name: "Get Deployment", method: "GET", path: "/v13/deployments/{idOrUrl}", description: "One deployment, with its state" },
    { name: "Get User", method: "GET", path: "/v2/user", description: "The token's own user" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{VERCEL_TOKEN}}" },
  check: { path: "/v2/user" },
  ...builtin,
};

export const netlifyIntegration: IntegrationDeclaration = {
  id: "netlify",
  name: "Netlify",
  icon: "🌐",
  description: "Sites, deploys and builds on Netlify",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. Open app.netlify.com/user/applications#personal-access-tokens\n2. New access token: name it Local Agent X\n3. Only if your Netlify team requires you to log in with SAML single sign-on: log in to the team that way first, then select Allow access to my SAML-based Netlify team. Without it, the token is denied access to that team\n4. Pick an Expiration date, then Generate token\n5. Copy it and paste it below",
  baseUrl: "https://api.netlify.com/api/v1",
  moneyWrites: ["/api/v1/accounts", "/api/v1/accounts/*", "/api/v1/sites/*/services/*/instances", "PUT /api/v1/sites/*/services/*/instances/*"],
  docsUrl: "https://docs.netlify.com/api/get-started/",
  credentials: [{ name: "NETLIFY_TOKEN", description: "Personal access token" }],
  endpoints: [
    { name: "List Sites", method: "GET", path: "/sites", description: "Your sites" },
    { name: "List Deploys", method: "GET", path: "/sites/{site_id}/deploys", description: "A site's deploys, newest first" },
    { name: "Start Build", method: "POST", path: "/sites/{site_id}/builds", description: "Rebuild and deploy a site" },
    { name: "Get User", method: "GET", path: "/user", description: "The token's own user" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{NETLIFY_TOKEN}}" },
  check: { path: "/user" },
  ...builtin,
};

export const cloudflareIntegration: IntegrationDeclaration = {
  id: "cloudflare",
  name: "Cloudflare",
  icon: "☁️",
  description: "Zones, DNS records and cache on Cloudflare, with what your API token allows",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. In dash.cloudflare.com select your profile icon → Settings, then User settings → API credentials → API tokens\n2. Create token, and name it Local Agent X\n3. Under Policies choose Start from scratch, then Start with a Zone policy, and set its scope to the zones (domains) the agent should reach\n4. To let the agent read your zones and DNS records, select: Zone Read, DNS Read\n5. To let it change DNS records, instead of DNS Read select: DNS Write\n6. To let it purge cache, also select: Cache Purge\n7. Continue to summary, Create token, copy it and paste it below",
  baseUrl: "https://api.cloudflare.com/client/v4",
  moneyWrites: [
    "/client/v4/accounts/*/registrar/registrations", "/client/v4/accounts/*/registrar/registrations/**", "/client/v4/accounts/*/registrar/domains/**",
    "/client/v4/accounts/*/subscriptions", "/client/v4/accounts/*/subscriptions/**", "/client/v4/accounts/*/bulk/subscriptions",
    "/client/v4/user/subscriptions", "/client/v4/user/subscriptions/*", "/client/v4/zones/*/subscription", "/client/v4/zones/*/subscriptions",
  ],
  docsUrl: "https://developers.cloudflare.com/api/",
  credentials: [{ name: "CLOUDFLARE_API_TOKEN", description: "API token" }],
  endpoints: [
    { name: "List Zones", method: "GET", path: "/zones", description: "Your domains", params: { name: { type: "string", description: "Only this domain" } } },
    { name: "List DNS Records", method: "GET", path: "/zones/{zone_id}/dns_records", description: "A zone's DNS records" },
    { name: "Create DNS Record", method: "POST", path: "/zones/{zone_id}/dns_records", description: "Add a DNS record", params: { type: { type: "string", required: true, description: "A, AAAA, CNAME, TXT, MX..." }, name: { type: "string", required: true, description: "Record name" }, content: { type: "string", required: true, description: "Record value" }, proxied: { type: "boolean", description: "Through Cloudflare's proxy" } } },
    { name: "Purge Cache", method: "POST", path: "/zones/{zone_id}/purge_cache", description: "Purge cached files", params: { files: { type: "array", description: "URLs to purge" }, purge_everything: { type: "boolean", description: "Purge the whole zone" } } },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{CLOUDFLARE_API_TOKEN}}" },
  // Cloudflare answers with `"success": false` inside the body when it refuses.
  check: { path: "/user/tokens/verify", okField: "success" },
  ...builtin,
};

export const supabaseIntegration: IntegrationDeclaration = {
  id: "supabase",
  name: "Supabase",
  icon: "⚡",
  description: "Your Supabase projects, organizations and edge functions, through the Management API",
  category: "developer",
  authType: "bearer_token",
  authInstructions: "1. Open supabase.com/dashboard/account/tokens\n2. Generate new token, name it Local Agent X. Under Expires in, the default is 7 days, and this connector stops working when the token expires: for longer, choose 90 days, Custom (up to one year) or Never (it works until you delete it)\n3. Under Resource access choose Organization (under Project the Organizations permission is not offered) and select the organizations the agent should see\n4. Under Permissions, set these to Read only: Projects (account-wide), Organizations, Edge Functions\n5. Review access, Create token, copy it (sbp_...) and paste it below\n\nThis token reaches all projects in the organizations you chose, and can only read: the projects, the organizations and the edge functions. A project's own data is reached with that project's API keys, not this token.",
  baseUrl: "https://api.supabase.com/v1",
  // A project, a replica, a branch and a bigger disk are each billed for as long as they run.
  moneyWrites: ["POST /v1/projects", "/v1/projects/*/billing/**", "POST /v1/projects/*/read-replicas/setup", "POST /v1/projects/*/branches", "POST /v1/projects/*/config/disk"],
  docsUrl: "https://supabase.com/docs/reference/api/introduction",
  credentials: [{ name: "SUPABASE_ACCESS_TOKEN", description: "Personal access token (sbp_...)" }],
  endpoints: [
    { name: "List Projects", method: "GET", path: "/projects", description: "Your projects, with their status and region" },
    { name: "List Organizations", method: "GET", path: "/organizations", description: "Your organizations" },
    { name: "List Functions", method: "GET", path: "/projects/{ref}/functions", description: "A project's edge functions" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{SUPABASE_ACCESS_TOKEN}}" },
  check: { path: "/projects" },
  ...builtin,
};
