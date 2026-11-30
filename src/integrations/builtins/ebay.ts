import type { IntegrationDeclaration } from "../types.js";

// eBay's application tokens last two hours, so this takes the keyset's App ID
// and Cert ID and LAX trades them for tokens itself (app-tokens.ts). That
// token searches and reads listings; a seller's orders and inventory need the
// seller to sign in, so those endpoints are user-scoped until LAX can.
export const ebayIntegration: IntegrationDeclaration = {
  id: "ebay",
  name: "eBay",
  icon: "🛒",
  description: "Search eBay listings and read item details. Your orders and inventory need sign-in, which LAX can't do yet",
  category: "commerce",
  authType: "bearer_token",
  authInstructions: "1. Go to developer.ebay.com and sign in (create a developer account if you have none)\n2. Open Application Keys and create a Production keyset. If eBay asks about marketplace account deletion notifications, apply for the exemption: this integration stores no eBay user data\n3. Copy the App ID (Client ID) and the Cert ID (Client Secret)\n4. Paste both below. LAX trades them for short-lived tokens itself",
  baseUrl: "https://api.ebay.com",
  docsUrl: "https://developer.ebay.com/docs",
  credentials: [
    { name: "EBAY_CLIENT_ID", description: "App ID (Client ID), from your Production keyset" },
    { name: "EBAY_CLIENT_SECRET", description: "Cert ID (Client Secret), from your Production keyset" },
  ],
  scopes: ["https://api.ebay.com/oauth/api_scope"],
  endpoints: [
    { name: "Search Items", method: "GET", path: "/buy/browse/v1/item_summary/search", description: "Search for items on eBay", params: { q: { type: "string", required: true, description: "Search keywords" }, limit: { type: "number", description: "Max results (1-200)" }, filter: { type: "string", description: "Filter string (price, condition, etc.)" } } },
    { name: "Get Item", method: "GET", path: "/buy/browse/v1/item/{item_id}", description: "Get full details for an item" },
    { name: "Get Orders", method: "GET", path: "/sell/fulfillment/v1/order", description: "List your sell orders", authScope: "user", params: { limit: { type: "number", description: "Max results" }, filter: { type: "string", description: "Order status filter" } } },
    { name: "Get My Items", method: "GET", path: "/sell/inventory/v1/inventory_item", description: "List your inventory items", authScope: "user", params: { limit: { type: "number", description: "Max results" }, offset: { type: "number", description: "Pagination offset" } } },
  ],
  headers: { "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" },
  auth: {
    type: "client_credentials",
    tokenUrl: "https://api.ebay.com/identity/v1/oauth2/token",
    clientId: "EBAY_CLIENT_ID",
    clientSecret: "EBAY_CLIENT_SECRET",
    accessToken: "EBAY_ACCESS_TOKEN",
    scope: "https://api.ebay.com/oauth/api_scope",
  },
  check: { path: "/buy/browse/v1/item_summary/search", query: "q=test&limit=1" },
  enabled: true,
  installed: false,
  builtin: true,
};
