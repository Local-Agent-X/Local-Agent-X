// Work and planning services a token reaches: databases, task lists, boards
// and scheduling. Each declares where its token goes (`auth`) and the one
// read that proves it works (`check`); declarations.test.ts pins both.
import type { IntegrationDeclaration } from "../types.js";

const builtin = { enabled: true, installed: false, builtin: true } as const;

export const airtableIntegration: IntegrationDeclaration = {
  id: "airtable",
  name: "Airtable",
  icon: "🗂️",
  description: "Bases, tables and records in Airtable",
  category: "work",
  authType: "bearer_token",
  authInstructions: "1. Open airtable.com/create/tokens\n2. Create token: name it Local Agent X\n3. Scopes: data.records:read and schema.bases:read (add data.records:write to let the agent add and change records)\n4. Access: the bases it may use\n5. Create, copy the token (pat...) and paste it below",
  baseUrl: "https://api.airtable.com/v0",
  moneyWrites: "none",
  docsUrl: "https://airtable.com/developers/web/api/introduction",
  credentials: [{ name: "AIRTABLE_TOKEN", description: "Personal access token (pat...)" }],
  endpoints: [
    { name: "List Bases", method: "GET", path: "/meta/bases", description: "The bases the token can reach" },
    { name: "List Tables", method: "GET", path: "/meta/bases/{baseId}/tables", description: "A base's tables and fields" },
    { name: "List Records", method: "GET", path: "/{baseId}/{tableIdOrName}", description: "A table's records", params: { filterByFormula: { type: "string", description: "Airtable formula, e.g. {Status}='Open'" }, maxRecords: { type: "number", description: "Max records" } } },
    { name: "Create Records", method: "POST", path: "/{baseId}/{tableIdOrName}", description: "Add up to 10 records", params: { records: { type: "array", required: true, description: "[{ fields: { ... } }]" } } },
    { name: "Update Records", method: "PATCH", path: "/{baseId}/{tableIdOrName}", description: "Change up to 10 records", params: { records: { type: "array", required: true, description: "[{ id, fields: { ... } }]" } } },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{AIRTABLE_TOKEN}}" },
  check: { path: "/meta/whoami" },
  ...builtin,
};

export const todoistIntegration: IntegrationDeclaration = {
  id: "todoist",
  name: "Todoist",
  icon: "✅",
  description: "Tasks and projects in Todoist",
  category: "work",
  authType: "bearer_token",
  authInstructions: "1. In Todoist open Settings → Integrations → Developer\n2. Copy your API token and paste it below",
  baseUrl: "https://api.todoist.com/api/v1",
  moneyWrites: "none",
  docsUrl: "https://developer.todoist.com/api/v1/",
  credentials: [{ name: "TODOIST_API_TOKEN", description: "API token" }],
  endpoints: [
    { name: "List Tasks", method: "GET", path: "/tasks", description: "Active tasks (paged: pass the returned next_cursor as cursor)", params: { project_id: { type: "string", description: "Only this project's" }, cursor: { type: "string", description: "Next page" } } },
    { name: "Create Task", method: "POST", path: "/tasks", description: "Add a task", params: { content: { type: "string", required: true, description: "Task text" }, due_string: { type: "string", description: "e.g. tomorrow at 5pm" }, project_id: { type: "string", description: "Project" } } },
    { name: "Complete Task", method: "POST", path: "/tasks/{task_id}/close", description: "Mark a task done" },
    { name: "List Projects", method: "GET", path: "/projects", description: "Your projects" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{TODOIST_API_TOKEN}}" },
  check: { path: "/projects" },
  ...builtin,
};

export const trelloIntegration: IntegrationDeclaration = {
  id: "trello",
  name: "Trello",
  icon: "📋",
  description: "Boards, lists and cards in Trello",
  category: "work",
  authType: "bearer_token",
  authInstructions: "1. Open trello.com/power-ups/admin and create a Power-Up (any name: it is only where the key lives)\n2. In it open API key, generate a key and copy it\n3. Next to the key, follow the Token link, allow access, and copy the token\n4. Paste both below",
  baseUrl: "https://api.trello.com/1",
  moneyWrites: "none",
  docsUrl: "https://developer.atlassian.com/cloud/trello/rest/",
  credentials: [
    { name: "TRELLO_TOKEN", description: "Token, from the link next to your API key" },
    { name: "TRELLO_API_KEY", description: "API key, from your Power-Up's API key page" },
  ],
  endpoints: [
    { name: "List Boards", method: "GET", path: "/members/me/boards", description: "Your boards" },
    { name: "List Lists", method: "GET", path: "/boards/{id}/lists", description: "A board's lists" },
    { name: "List Cards", method: "GET", path: "/boards/{id}/cards", description: "A board's open cards" },
    { name: "Create Card", method: "POST", path: "/cards", description: "Add a card to a list", params: { idList: { type: "string", required: true, description: "List ID" }, name: { type: "string", required: true, description: "Card title" }, desc: { type: "string", description: "Description" } } },
    { name: "Update Card", method: "PUT", path: "/cards/{id}", description: "Move, rename or archive a card", params: { idList: { type: "string", description: "Move to this list" }, name: { type: "string", description: "New title" }, closed: { type: "boolean", description: "Archive it" } } },
  ],
  headers: {},
  // Trello takes the key and token together in one OAuth-style header.
  auth: { type: "header", header: "Authorization", value: "OAuth oauth_consumer_key=\"{{TRELLO_API_KEY}}\", oauth_token=\"{{TRELLO_TOKEN}}\"" },
  check: { path: "/members/me" },
  ...builtin,
};

export const asanaIntegration: IntegrationDeclaration = {
  id: "asana",
  name: "Asana",
  icon: "🎯",
  description: "Workspaces, projects and tasks in Asana",
  category: "work",
  authType: "bearer_token",
  authInstructions: "1. Open app.asana.com/0/my-apps\n2. Create new token, name it Local Agent X\n3. Copy it and paste it below",
  baseUrl: "https://app.asana.com/api/1.0",
  moneyWrites: "none",
  docsUrl: "https://developers.asana.com/reference/rest-api-reference",
  credentials: [{ name: "ASANA_TOKEN", description: "Personal access token" }],
  endpoints: [
    { name: "List Workspaces", method: "GET", path: "/workspaces", description: "Your workspaces" },
    { name: "List Projects", method: "GET", path: "/projects", description: "A workspace's projects", params: { workspace: { type: "string", required: true, description: "Workspace GID" } } },
    { name: "List Tasks", method: "GET", path: "/tasks", description: "A project's tasks, or one person's in a workspace", params: { project: { type: "string", description: "Project GID" }, assignee: { type: "string", description: "me, with workspace" }, workspace: { type: "string", description: "Workspace GID" }, completed_since: { type: "string", description: "now for only open tasks" } } },
    { name: "Create Task", method: "POST", path: "/tasks", description: "Add a task, sent as { data: { name, projects or workspace } }", params: { data: { type: "object", required: true, description: "{ name, notes, projects: [gid], due_on }" } } },
    { name: "Update Task", method: "PUT", path: "/tasks/{task_gid}", description: "Change or complete a task, sent as { data: { completed: true } }", params: { data: { type: "object", required: true, description: "Fields to change" } } },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{ASANA_TOKEN}}" },
  check: { path: "/users/me" },
  ...builtin,
};

export const clickupIntegration: IntegrationDeclaration = {
  id: "clickup",
  name: "ClickUp",
  icon: "🟣",
  description: "Workspaces, lists and tasks in ClickUp",
  category: "work",
  authType: "bearer_token",
  authInstructions: "1. In ClickUp open your avatar → Settings → Apps\n2. Under API Token, generate (or copy) your personal token (pk_...)\n3. Paste it below",
  baseUrl: "https://api.clickup.com/api/v2",
  moneyWrites: "none",
  docsUrl: "https://developer.clickup.com/reference",
  credentials: [{ name: "CLICKUP_API_TOKEN", description: "Personal API token (pk_...)" }],
  endpoints: [
    { name: "List Workspaces", method: "GET", path: "/team", description: "Your workspaces (ClickUp calls them teams)" },
    { name: "List Spaces", method: "GET", path: "/team/{team_id}/space", description: "A workspace's spaces" },
    { name: "List Tasks", method: "GET", path: "/list/{list_id}/task", description: "A list's tasks" },
    { name: "Create Task", method: "POST", path: "/list/{list_id}/task", description: "Add a task to a list", params: { name: { type: "string", required: true, description: "Task name" }, description: { type: "string", description: "Description" }, due_date: { type: "number", description: "Due date, Unix milliseconds" } } },
    { name: "Update Task", method: "PUT", path: "/task/{task_id}", description: "Change a task", params: { name: { type: "string", description: "New name" }, status: { type: "string", description: "New status" } } },
  ],
  headers: {},
  // ClickUp takes a personal token bare, with no "Bearer".
  auth: { type: "header", header: "Authorization", value: "{{CLICKUP_API_TOKEN}}" },
  check: { path: "/user" },
  ...builtin,
};

export const calendlyIntegration: IntegrationDeclaration = {
  id: "calendly",
  name: "Calendly",
  icon: "📆",
  description: "Your Calendly event types and booked meetings",
  category: "work",
  authType: "bearer_token",
  authInstructions: "1. In Calendly open the Profile menu → Developer → Personal access tokens (no Developer there yet? Use calendly.com/integrations)\n2. Create personal access token: name it Local Agent X\n3. Scopes: users:read, event_types:read and scheduled_events:read\n4. Create, enter the code Calendly emails you, copy the token (it is shown only once) and paste it below",
  baseUrl: "https://api.calendly.com",
  moneyWrites: "none",
  docsUrl: "https://developer.calendly.com/api-docs",
  credentials: [{ name: "CALENDLY_TOKEN", description: "Personal access token" }],
  endpoints: [
    { name: "Get Me", method: "GET", path: "/users/me", description: "Your user, whose uri the other calls take as `user`" },
    { name: "List Event Types", method: "GET", path: "/event_types", description: "Your meeting types", params: { user: { type: "string", required: true, description: "Your user uri" } } },
    { name: "List Meetings", method: "GET", path: "/scheduled_events", description: "Booked meetings", params: { user: { type: "string", required: true, description: "Your user uri" }, min_start_time: { type: "string", description: "ISO time" }, status: { type: "string", description: "active or canceled" } } },
    { name: "List Invitees", method: "GET", path: "/scheduled_events/{uuid}/invitees", description: "Who booked a meeting" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{CALENDLY_TOKEN}}" },
  check: { path: "/users/me" },
  ...builtin,
};
