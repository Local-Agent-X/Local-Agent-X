import type { IntegrationDeclaration } from "../types.js";

export const notionIntegration: IntegrationDeclaration = {
  id: "notion",
  name: "Notion",
  icon: "📝",
  description: "Databases, pages, blocks — manage your Notion workspace",
  category: "work",
  authType: "bearer_token",
  authInstructions: "1. Open app.notion.com/developers/connections and, in the sidebar, switch to the workspace the agent should use (a connection can't be moved to another workspace)\n2. On the Developer connections tab, select New connection. If you can't create one, ask a Workspace Owner\n3. Enter a name, choose API token under Authentication method, then select Create connection\n4. On the Configuration tab, copy the API token and paste it below\n5. On the Content access tab, select Edit access and choose the pages and databases the agent may use; until you do, it can't read any",
  baseUrl: "https://api.notion.com/v1",
  moneyWrites: "none",
  docsUrl: "https://developers.notion.com/reference",
  credentials: [{ name: "NOTION_API_KEY" }],
  endpoints: [
    { name: "Search", method: "POST", path: "/search", description: "Search pages and databases", params: { query: { type: "string", description: "Search text" }, filter: { type: "object", description: "Filter by page or database" } } },
    { name: "Query Database", method: "POST", path: "/databases/{database_id}/query", description: "Query a Notion database", params: { filter: { type: "object", description: "Filter conditions" }, sorts: { type: "array", description: "Sort criteria" } } },
    { name: "Create Page", method: "POST", path: "/pages", description: "Create a new page", params: { parent: { type: "object", required: true, description: "Parent database or page" }, properties: { type: "object", required: true, description: "Page properties" } } },
    { name: "Get Page", method: "GET", path: "/pages/{page_id}", description: "Retrieve a page" },
    { name: "Update Page", method: "PATCH", path: "/pages/{page_id}", description: "Update page properties", params: { properties: { type: "object", required: true, description: "Properties to update" } } },
    { name: "List Databases", method: "POST", path: "/search", description: "List all databases", params: { filter: { type: "object", description: '{ "property": "object", "value": "database" }' } } },
  ],
  headers: { "Notion-Version": "2022-06-28" },
  auth: { type: "header", header: "Authorization", value: "Bearer {{NOTION_API_KEY}}" },
  check: { path: "/users/me" },
  enabled: true,
  installed: false,
  builtin: true,
};
