import { SIGN_IN_RELAY } from "../signin-relay.js";
import type { IntegrationDeclaration } from "../types.js";

// eBay's application tokens last two hours, so this takes the keyset's App ID
// and Cert ID and LAX trades them for tokens itself (app-tokens.ts): that is
// what searching and reading listings use. A seller's orders and inventory
// need the seller to sign in (integrations/oauth-signin.ts), through the same
// keyset. eBay redirects only to https, so the keyset's RuName accepts at the
// agentxos sign-in relay (integrations/signin-relay.ts), and the RuName, not
// a URL, is what the sign-in names as its redirect.
export const ebayIntegration: IntegrationDeclaration = {
  id: "ebay",
  name: "eBay",
  icon: "🛒",
  description: "Search eBay listings and read item details; signed in, your seller orders and Inventory API items too",
  category: "commerce",
  authType: "oauth2",
  authInstructions: [
    "1. Go to developer.ebay.com and sign in (create a developer account if you have none)",
    "2. Open Application Keys and create a Production keyset. If eBay asks about marketplace account deletion notifications, apply for the exemption: this integration stores no eBay user data",
    "3. Copy the App ID (Client ID) and the Cert ID (Client Secret). LAX trades them for short-lived tokens itself, which is all searching needs",
    "",
    "To sign in for your orders and your Inventory API items (not listings made on ebay.com, unless migrated to that API):",
    "4. Next to the keyset, open User Tokens, then Get a Token from eBay via Your Application, and add an eBay Redirect URL (a RuName)",
    `5. Set its Your auth accepted URL and Your auth declined URL to ${SIGN_IN_RELAY}, save, and copy the RuName (eBay Redirect URL name)`,
    "6. Paste the RuName below with the IDs, then Sign in with eBay",
  ].join("\n"),
  baseUrl: "https://api.ebay.com",
  moneyWrites: [
    // eBay serves orders and payment disputes from hosts of their own.
    "https://apix.ebay.com/buy/order/**", "/buy/order/**", "POST /buy/offer/**",
    "https://apiz.ebay.com/sell/fulfillment/*/payment_dispute/*/accept", "https://apiz.ebay.com/sell/fulfillment/*/payment_dispute/*/contest",
    "/sell/fulfillment/*/order/*/issue_refund", "/post-order/**", "/sell/logistics/**",
    "/sell/marketing/*/ad_campaign", "/sell/marketing/*/ad_campaign/**", "/ws/api.dll",
  ],
  docsUrl: "https://developer.ebay.com/docs",
  credentials: [
    { name: "EBAY_CLIENT_ID", description: "App ID (Client ID), from your Production keyset" },
    { name: "EBAY_CLIENT_SECRET", description: "Cert ID (Client Secret), from your Production keyset" },
    { name: "EBAY_RUNAME", secret: false, required: false, description: "RuName (eBay Redirect URL name)" },
  ],
  scopes: ["https://api.ebay.com/oauth/api_scope"],
  endpoints: [
    { name: "Search Items", method: "GET", path: "/buy/browse/v1/item_summary/search", description: "Search for items on eBay", params: { q: { type: "string", required: true, description: "Search keywords" }, limit: { type: "number", description: "Max results (1-200)" }, filter: { type: "string", description: "Filter string (price, condition, etc.)" } } },
    { name: "Get Item", method: "GET", path: "/buy/browse/v1/item/{item_id}", description: "Get full details for an item" },
    { name: "Get Orders", method: "GET", path: "/sell/fulfillment/v1/order", description: "List your sell orders", authScope: "user", params: { limit: { type: "number", description: "Max results" }, filter: { type: "string", description: "Order status filter" } } },
    { name: "Get Order", method: "GET", path: "/sell/fulfillment/v1/order/{order_id}", description: "One of your sell orders, in full", authScope: "user" },
    { name: "Mark Order Shipped", method: "POST", path: "/sell/fulfillment/v1/order/{order_id}/shipping_fulfillment", description: "Add tracking to an order: { lineItems: [{ lineItemId, quantity }], shippingCarrierCode, trackingNumber }", authScope: "user", scopeOption: "orders-manage" },
    { name: "Get My Items", method: "GET", path: "/sell/inventory/v1/inventory_item", description: "List your eBay Inventory API items: not listings made on ebay.com or through the Trading API, unless migrated to the Inventory API, so an empty list does not mean nothing is listed", authScope: "user", params: { limit: { type: "number", description: "Max results" }, offset: { type: "number", description: "Pagination offset" } } },
    { name: "Update Item", method: "PUT", path: "/sell/inventory/v1/inventory_item/{sku}", description: "Create or replace an inventory item by SKU (quantity, condition, product details)", authScope: "user", scopeOption: "inventory-manage" },
  ],
  // Inventory writes require Content-Language, and Inventory calls refuse the
  // `accept-language: *` that fetch sends when a request names none.
  headers: { "X-EBAY-C-MARKETPLACE-ID": "EBAY_US", "Content-Language": "en-US", "Accept-Language": "en-US" },
  auth: {
    type: "oauth",
    authorizeUrl: "https://auth.ebay.com/oauth2/authorize",
    tokenUrl: "https://api.ebay.com/identity/v1/oauth2/token",
    revokeUrl: "https://api.ebay.com/identity/v1/oauth2/token/revoke",
    clientId: "EBAY_CLIENT_ID",
    clientSecret: "EBAY_CLIENT_SECRET",
    refreshToken: "EBAY_REFRESH_TOKEN",
    accessToken: "EBAY_ACCESS_TOKEN",
    scopes: [
      "https://api.ebay.com/oauth/api_scope",
      "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly",
      "https://api.ebay.com/oauth/api_scope/sell.inventory.readonly",
      "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
    ],
    options: [
      { id: "orders-manage", label: "Mark orders shipped", scopes: ["https://api.ebay.com/oauth/api_scope/sell.fulfillment"] },
      { id: "inventory-manage", label: "Create and change inventory items", scopes: ["https://api.ebay.com/oauth/api_scope/sell.inventory"] },
    ],
    relay: { redirectName: "EBAY_RUNAME" },
    pkce: false,
    sendCredentials: "basic",
    account: { path: "https://apiz.ebay.com/commerce/identity/v1/user/", field: "username" },
    withoutSignIn: {
      type: "client_credentials",
      tokenUrl: "https://api.ebay.com/identity/v1/oauth2/token",
      clientSecret: "EBAY_CLIENT_SECRET",
      scope: "https://api.ebay.com/oauth/api_scope",
    },
  },
  check: { path: "/buy/browse/v1/item_summary/search", query: "q=test&limit=1" },
  enabled: true,
  installed: false,
  builtin: true,
};
