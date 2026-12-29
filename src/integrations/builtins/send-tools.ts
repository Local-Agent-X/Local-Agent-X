// Services that send for you: text messages and email. Each declares where
// its credential goes (`auth`) and the one read that proves it works
// (`check`); declarations.test.ts pins both.
import type { IntegrationDeclaration } from "../types.js";

const builtin = { enabled: true, installed: false, builtin: true } as const;

export const twilioIntegration: IntegrationDeclaration = {
  id: "twilio",
  name: "Twilio",
  icon: "📱",
  description: "Send and read text messages through your Twilio number",
  category: "communication",
  authType: "api_key",
  authInstructions: "1. Open console.twilio.com\n2. On the account dashboard, under Account Info, copy the Account SID (AC...) and the Auth Token\n3. Paste both below\n\nEach text you send is charged to your Twilio account.",
  // The Account SID is in every URL, so it is the integration's address
  // value, not a vault secret: the agent sees it in the base URL.
  baseUrl: "https://api.twilio.com/2010-04-01/Accounts/{{TWILIO_ACCOUNT_SID}}",
  // Buying a number; a POST to one you have only changes its settings.
  moneyWrites: ["POST /*/Accounts/*/IncomingPhoneNumbers", ...["Local", "Mobile", "TollFree"].map((type) => `POST /*/Accounts/*/IncomingPhoneNumbers/${type}`)],
  docsUrl: "https://www.twilio.com/docs/messaging/api/message-resource",
  credentials: [
    { name: "TWILIO_AUTH_TOKEN", description: "Auth Token, from Account Info" },
    { name: "TWILIO_ACCOUNT_SID", secret: false, description: "Account SID (AC...), from Account Info" },
  ],
  site: { name: "TWILIO_ACCOUNT_SID", pattern: "AC[0-9a-fA-F]{32}" },
  endpoints: [
    { name: "Send Message", method: "POST", path: "/Messages.json", description: "Send a text. Form-encoded: set Content-Type to application/x-www-form-urlencoded and percent-encode every value (+ is %2B, & is %26, a space is %20), numbers in E.164, e.g. To=%2B15551234567&From=%2B15557654321&Body=Salt%20%26%20pepper", params: { To: { type: "string", required: true, description: "Recipient, E.164 (+15551234567)" }, From: { type: "string", required: true, description: "Your Twilio number, E.164" }, Body: { type: "string", required: true, description: "Message text" } } },
    { name: "List Messages", method: "GET", path: "/Messages.json", description: "Sent and received texts, newest first", params: { To: { type: "string", description: "Only to this number" }, From: { type: "string", description: "Only from this number" }, PageSize: { type: "number", description: "Max results" } } },
    { name: "List Numbers", method: "GET", path: "/IncomingPhoneNumbers.json", description: "Your Twilio numbers" },
  ],
  headers: {},
  auth: { type: "basic", username: "TWILIO_ACCOUNT_SID", password: "TWILIO_AUTH_TOKEN", encoded: "TWILIO_BASIC_AUTH" },
  check: { path: "/Messages.json", query: "PageSize=1" },
  ...builtin,
};

export const resendIntegration: IntegrationDeclaration = {
  id: "resend",
  name: "Resend",
  icon: "✉️",
  description: "Send email from your own domain through Resend",
  category: "communication",
  authType: "bearer_token",
  authInstructions: "1. Open resend.com/api-keys\n2. Create API key: name it Local Agent X; Permission: Full access (Test reads your domains, which a sending-only key can't)\n3. Copy it (re_...) and paste it below\n\nYou send from an address on a domain you verified in Resend.",
  baseUrl: "https://api.resend.com",
  moneyWrites: "none",
  docsUrl: "https://resend.com/docs/api-reference/introduction",
  credentials: [{ name: "RESEND_API_KEY", description: "API key (re_...)" }],
  endpoints: [
    { name: "Send Email", method: "POST", path: "/emails", description: "Send an email", params: { from: { type: "string", required: true, description: "Name <you@your-domain>" }, to: { type: "array", required: true, description: "Recipients" }, subject: { type: "string", required: true, description: "Subject" }, html: { type: "string", description: "HTML body" }, text: { type: "string", description: "Plain-text body" } } },
    { name: "Get Email", method: "GET", path: "/emails/{id}", description: "A sent email and its delivery status" },
    { name: "List Domains", method: "GET", path: "/domains", description: "Your sending domains" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{RESEND_API_KEY}}" },
  check: { path: "/domains" },
  ...builtin,
};

export const sendgridIntegration: IntegrationDeclaration = {
  id: "sendgrid",
  name: "SendGrid",
  icon: "📨",
  description: "Send email through SendGrid",
  category: "communication",
  authType: "bearer_token",
  authInstructions: "1. In SendGrid open Settings → API Keys (app.sendgrid.com/settings/api_keys)\n2. Create API Key: name it Local Agent X; Restricted Access with Mail Send on\n3. Copy it (SG....) and paste it below\n\nYou send from an address SendGrid has verified (Settings → Sender Authentication).",
  baseUrl: "https://api.sendgrid.com/v3",
  moneyWrites: ["POST /v3/ips", "POST /v3/send_ips/ips"],
  docsUrl: "https://www.twilio.com/docs/sendgrid/api-reference",
  credentials: [{ name: "SENDGRID_API_KEY", description: "API key (SG....)" }],
  endpoints: [
    { name: "Send Email", method: "POST", path: "/mail/send", description: "Send an email", params: { personalizations: { type: "array", required: true, description: "[{ to: [{ email }] }]" }, from: { type: "object", required: true, description: "{ email, name }" }, subject: { type: "string", required: true, description: "Subject" }, content: { type: "array", required: true, description: "[{ type: \"text/plain\", value }]" } } },
    { name: "Key Scopes", method: "GET", path: "/scopes", description: "What this key may do" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{SENDGRID_API_KEY}}" },
  check: { path: "/scopes" },
  ...builtin,
};

export const postmarkIntegration: IntegrationDeclaration = {
  id: "postmark",
  name: "Postmark",
  icon: "📮",
  description: "Send email and read delivery history through Postmark",
  category: "communication",
  authType: "api_key",
  authInstructions: "1. In Postmark open your server, then API Tokens (account.postmarkapp.com/servers)\n2. Copy the Server API token and paste it below",
  baseUrl: "https://api.postmarkapp.com",
  moneyWrites: "none",
  docsUrl: "https://postmarkapp.com/developer",
  credentials: [{ name: "POSTMARK_SERVER_TOKEN", description: "Server API token" }],
  endpoints: [
    { name: "Send Email", method: "POST", path: "/email", description: "Send an email", params: { From: { type: "string", required: true, description: "A verified sender" }, To: { type: "string", required: true, description: "Recipient" }, Subject: { type: "string", required: true, description: "Subject" }, TextBody: { type: "string", description: "Plain-text body" }, HtmlBody: { type: "string", description: "HTML body" } } },
    { name: "List Sent", method: "GET", path: "/messages/outbound", description: "Sent messages. count (at most 500) and offset are both required, e.g. ?count=50&offset=0; count + offset can reach 10000", params: { count: { type: "number", required: true, description: "Max results" }, offset: { type: "number", required: true, description: "Start at (0)" } } },
    { name: "Get Server", method: "GET", path: "/server", description: "This server's settings" },
  ],
  headers: { Accept: "application/json" },
  auth: { type: "header", header: "X-Postmark-Server-Token", value: "{{POSTMARK_SERVER_TOKEN}}" },
  check: { path: "/server" },
  ...builtin,
};
