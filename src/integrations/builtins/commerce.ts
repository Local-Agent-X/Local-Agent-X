// Shops and payments, read-only by default (the owner's call, 2026-11-29):
// the setup steps create keys that can read and not change anything, so the
// agent can't move money or edit a store unless the user grants more.
import type { IntegrationDeclaration } from "../types.js";

const builtin = { enabled: true, installed: false, builtin: true } as const;

// Shopify stopped letting stores create admin custom apps with a permanent
// token on 2026-01-01. An app made in the Dev Dashboard has a client ID and
// secret, traded at the store for a token that lasts a day (the
// client-credentials grant; app-tokens.ts renews it). Shopify allows that
// only for a store in the same organization as the app. A sign-in to a store
// outside it is not offered: since 2026-11-20 such an install needs an IP
// allowlist on the app, and every Admin API call from the user's own
// connection outside it is refused.
export const shopifyIntegration: IntegrationDeclaration = {
  id: "shopify",
  name: "Shopify",
  icon: "🛍️",
  description: "Orders, products, customers and inventory in your Shopify store, read-only unless you grant more",
  category: "commerce",
  authType: "bearer_token",
  authInstructions: [
    "1. Open dev.shopify.com/dashboard, signed in with your store's Shopify account, and create an app named Local Agent X",
    "2. Create a version of it with these Admin API scopes: read_orders, read_products, read_customers, read_inventory. Leave out every write_ scope: the agent then can't change your store",
    "3. Install the app on your store",
    "4. Open the app's Settings and copy the Client ID and Client secret",
    "5. Your store is the part before .myshopify.com in your admin address",
    "",
    "LAX trades the client ID and secret for a token that lasts a day and renews it itself. Shopify allows this only for a store in the same Shopify organization as the app: if Test says shop_not_permitted, create the app again while signed in with the store's own Shopify account. (An app installed on a store outside its organization would need an IP allowlist naming your home connection for every call, so LAX doesn't connect that way.)",
    "",
    "With read_orders the agent can see only orders created in the last 60 days, so it can't total a whole year's sales. Shopify gives access to older orders only to an app that also has the read_all_orders scope.",
  ].join("\n"),
  baseUrl: "https://{{SHOPIFY_STORE}}.myshopify.com/admin/api/2026-07",
  moneyWrites: {
    calls: [
      "POST /admin/**/orders", "POST /admin/**/orders/*/cancel", "POST /admin/**/orders/*/refunds", "POST /admin/**/orders/*/transactions",
      "/admin/**/draft_orders/*/complete", "POST /admin/**/gift_cards", "POST /admin/**/gift_cards/*/adjustments",
      "POST /admin/**/application_charges", "POST /admin/**/recurring_application_charges", "/admin/**/recurring_application_charges/*/customize",
      "POST /admin/**/recurring_application_charges/*/usage_charges",
    ],
    graphql: {
      path: "/admin/**/graphql",
      mutations: [
        "refundCreate", "returnRefund", "returnProcess", "orderCreate", "orderCancel", "orderCapture", "orderMarkAsPaid", "orderEditCommit",
        "orderCreateMandatePayment", "orderCreateManualPayment", "draftOrderComplete", "transactionVoid", "paymentScheduleCapture",
        "giftCardCreate", "giftCardCredit", "giftCardDebit", "storeCreditAccountCredit", "storeCreditAccountDebit",
        "subscriptionBillingAttemptCreate", "subscriptionBillingCycleCharge", "subscriptionBillingCycleBulkCharge",
        "subscriptionContractCreate", "subscriptionContractAtomicCreate", "subscriptionContractActivate", "subscriptionContractSetNextBillingDate",
        "subscriptionDraftCommit", "subscriptionBillingCycleContractDraftCommit",
        "appPurchaseOneTimeCreate", "appSubscriptionCreate", "appSubscriptionLineItemUpdate",
        "shippingLabelPurchase", "shopifyPaymentsPayoutAlternateCurrencyCreate",
      ],
    },
  },
  docsUrl: "https://shopify.dev/docs/api/admin-graphql",
  credentials: [
    { name: "SHOPIFY_CLIENT_ID", description: "Client ID, from the app's Settings in the Dev Dashboard" },
    { name: "SHOPIFY_CLIENT_SECRET", description: "Client secret, from the same page" },
    { name: "SHOPIFY_STORE", secret: false, description: "Your store: the part before .myshopify.com" },
  ],
  site: { name: "SHOPIFY_STORE", pattern: "[a-zA-Z0-9][a-zA-Z0-9-]{0,62}" },
  endpoints: [
    { name: "GraphQL", method: "POST", path: "/graphql.json", description: "An Admin GraphQL query, sent as {\"query\": \"...\"}; e.g. { orders(first: 10, reverse: true) { nodes { name createdAt displayFinancialStatus totalPriceSet { shopMoney { amount currencyCode } } } } }. The read_orders scope covers only orders created in the last 60 days (older ones need read_all_orders too): say so when a question reaches further back, and never present them as all orders", params: { query: { type: "string", required: true, description: "GraphQL query" }, variables: { type: "object", description: "Query variables" } } },
  ],
  headers: {},
  auth: {
    type: "client_credentials",
    tokenUrl: "https://{{SHOPIFY_STORE}}.myshopify.com/admin/oauth/access_token",
    clientId: "SHOPIFY_CLIENT_ID",
    clientSecret: "SHOPIFY_CLIENT_SECRET",
    accessToken: "SHOPIFY_ACCESS_TOKEN",
    sendCredentials: "body",
    tokenHeader: { header: "X-Shopify-Access-Token", value: "{{SHOPIFY_ACCESS_TOKEN}}" },
  },
  check: { path: "/graphql.json", body: "{\"query\":\"{ shop { name } }\"}", okField: "data" },
  ...builtin,
};

export const stripeIntegration: IntegrationDeclaration = {
  id: "stripe",
  name: "Stripe",
  icon: "💳",
  description: "Your Stripe balance, payments, customers, invoices and payouts, read-only unless you give the key more",
  category: "commerce",
  authType: "api_key",
  authInstructions: [
    "1. Open dashboard.stripe.com/apikeys and select Create secret key",
    "2. On Choose how you'll use this key, select Giving an AI agent access to operate your account",
    "3. On Assign permissions to your key, choose custom permissions, not either full access option",
    "4. Set Read on Balance, Charges and Refunds, Customers, Invoices, PaymentIntents and Payouts; leave everything else at None, so the agent can't move money",
    "5. On Name and review your key, name it Local Agent X and click Create key, then copy the key: Stripe won't show a live key again",
    "6. Paste it below. It starts with rk_live_; one that starts with sk_ has full access, so don't paste it: create another with custom permissions",
  ].join("\n"),
  baseUrl: "https://api.stripe.com/v1",
  moneyWrites: "all",
  docsUrl: "https://docs.stripe.com/api",
  credentials: [{ name: "STRIPE_RESTRICTED_KEY", description: "Restricted key (rk_live_...)" }],
  endpoints: [
    { name: "Get Balance", method: "GET", path: "/balance", description: "Available and pending balance" },
    { name: "List Charges", method: "GET", path: "/charges", description: "Payments, newest first", params: { limit: { type: "number", description: "Max results (1-100)" }, customer: { type: "string", description: "Only this customer's" } } },
    { name: "List Payment Intents", method: "GET", path: "/payment_intents", description: "Payment attempts and their status", params: { limit: { type: "number", description: "Max results" } } },
    { name: "List Customers", method: "GET", path: "/customers", description: "Customers", params: { email: { type: "string", description: "Only this email" }, limit: { type: "number", description: "Max results" } } },
    { name: "List Invoices", method: "GET", path: "/invoices", description: "Invoices", params: { customer: { type: "string", description: "Only this customer's" }, status: { type: "string", description: "draft, open, paid, void" } } },
    { name: "List Payouts", method: "GET", path: "/payouts", description: "Payouts to your bank" },
    { name: "List Balance Transactions", method: "GET", path: "/balance_transactions", description: "Every movement in your balance, with fees" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{STRIPE_RESTRICTED_KEY}}" },
  check: { path: "/balance" },
  ...builtin,
};
