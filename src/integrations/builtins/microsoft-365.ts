import type { IntegrationDeclaration } from "../types.js";

// Outlook mail, the Outlook calendar and OneDrive for the person who signs in
// (integrations/oauth-signin.ts), on the same defaults as Google: read all
// three and send mail, and the user adds the rest at sign-in. An endpoint that
// needs one of those is offered to the agent only once it is granted.
//
// The sign-in goes through LAX's own Microsoft app (integrations/
// oauth-clients.ts) or, for a user who registered one, their own. A
// Microsoft desktop app has no secret (PKCE proves the sign-in) and may
// redirect to localhost on any port, so the app needs only that address.
// Microsoft has no way to revoke one app's sign-in: Disconnect forgets it, and
// the account's own app page removes it at Microsoft.
//
// Work and school accounts: since 2025 Microsoft's default consent policy
// lets a user approve sending mail and reading files, but not reading mail or
// the calendar, for an app outside their organization; an admin approves
// those once (or the user picks fewer). Personal accounts approve all of it.
export const microsoft365Integration: IntegrationDeclaration = {
  id: "microsoft-365",
  name: "Microsoft 365",
  icon: "🟧",
  description: "Outlook mail, Outlook calendar and OneDrive: read them all and send mail, plus whatever more you allow",
  category: "work",
  authType: "oauth2",
  authInstructions: [
    "Press Sign in with Microsoft and approve in the browser tab that opens. Personal (outlook.com, hotmail.com) and work or school accounts both work; at work or school, your admin may have to approve Local Agent X first.",
    "",
    "To sign in through your own Microsoft app instead (an admin who wants their own, or before LAX's app is set up):",
    "1. In entra.microsoft.com (a personal Microsoft account needs a free directory first: the page offers to create one) go to App registrations, then New registration",
    "2. Name it anything. Under Supported account types choose Any Entra ID Tenant + Personal Microsoft accounts, or Multiple Entra ID tenants if you only use work or school accounts. The other choices can't sign in here",
    "3. Under Redirect URI pick Public client/native (mobile & desktop) and enter http://localhost, then Register",
    "4. Copy the Application (client) ID from the Overview page. There is no secret to make",
    "5. Open Use your own Microsoft app below, paste the ID, then Sign in with Microsoft",
  ].join("\n"),
  baseUrl: "https://graph.microsoft.com/v1.0",
  moneyWrites: "none",
  docsUrl: "https://learn.microsoft.com/graph/overview",
  credentials: [],
  endpoints: [
    { name: "Search Mail", method: "GET", path: "/me/messages", description: "Your mail, newest first; $search finds words", params: { $search: { type: "string", description: "Words to find, in double quotes: \"invoice from:alice\"" }, $top: { type: "number", description: "Max results" }, $select: { type: "string", description: "e.g. subject,from,receivedDateTime,bodyPreview" } } },
    { name: "Read Message", method: "GET", path: "/me/messages/{id}", description: "One message, with its body" },
    { name: "Send Mail", method: "POST", path: "/me/sendMail", description: "Send an email: { message: { subject, body: { contentType: \"Text\", content }, toRecipients: [{ emailAddress: { address } }] } }", params: { message: { type: "object", required: true, description: "subject, body, toRecipients" } } },
    { name: "Organize Mail", method: "PATCH", path: "/me/messages/{id}", description: "Mark read ({ isRead: true }) or set categories; move with POST /me/messages/{id}/move { destinationId: \"archive\" }", scopeOption: "mail-organize" },
    { name: "List Events", method: "GET", path: "/me/calendarView", description: "Your events between two times, repeats expanded", params: { startDateTime: { type: "string", required: true, description: "ISO 8601 start, e.g. 2026-12-01T00:00:00Z" }, endDateTime: { type: "string", required: true, description: "ISO 8601 end" } } },
    { name: "Add Event", method: "POST", path: "/me/events", description: "Create an event: { subject, start: { dateTime, timeZone }, end: { dateTime, timeZone } }", scopeOption: "calendar-write", params: { subject: { type: "string", required: true, description: "Title" }, start: { type: "object", required: true, description: "{ dateTime, timeZone }" }, end: { type: "object", required: true, description: "{ dateTime, timeZone }" } } },
    { name: "Change Event", method: "PATCH", path: "/me/events/{id}", description: "Change an event", scopeOption: "calendar-write" },
    { name: "Find Files", method: "GET", path: "/me/drive/root/search(q='{query}')", description: "Search OneDrive by name and content" },
    { name: "Read File", method: "GET", path: "/me/drive/items/{id}/content", description: "A file's content" },
    { name: "Create File", method: "PUT", path: "/me/drive/root:/{filename}:/content", description: "Upload a file (up to 250 MB) to OneDrive by name; the body is the content", scopeOption: "files-write" },
  ],
  headers: {},
  auth: {
    type: "oauth",
    client: "microsoft",
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    clientId: "MICROSOFT_OAUTH_CLIENT_ID",
    refreshToken: "MICROSOFT_REFRESH_TOKEN",
    accessToken: "MICROSOFT_ACCESS_TOKEN",
    // offline_access is what makes Microsoft hand out a refresh token.
    // profile carries the name a work account signs in with, which may be all
    // there is when it has no email.
    scopes: ["openid", "email", "profile", "offline_access", "User.Read", "Mail.Read", "Mail.Send", "Calendars.Read", "Files.Read"],
    options: [
      { id: "calendar-write", label: "Add and change calendar events", scopes: ["Calendars.ReadWrite"] },
      { id: "files-write", label: "Create and change files in OneDrive", scopes: ["Files.ReadWrite"] },
      { id: "mail-organize", label: "Organize mail: move, archive, mark read", scopes: ["Mail.ReadWrite"] },
    ],
    // Lets someone with a personal and a work account pick which one.
    authorizeParams: { prompt: "select_account" },
    // The app registers http://localhost; Microsoft ignores the port.
    redirect: { host: "localhost" },
  },
  check: { path: "/me" },
  enabled: true,
  installed: false,
  builtin: true,
};
