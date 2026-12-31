import type { IntegrationDeclaration } from "../types.js";

const G = "https://www.googleapis.com/auth/";

// Gmail, Calendar and Drive for the person who signs in (integrations/
// oauth-signin.ts). By default the agent reads all three and sends mail (the
// owner's call, 2026-11-29); changing the calendar, writing Drive files and
// organizing mail are each the user's to add at sign-in. An endpoint that
// needs one of those is offered to the agent only once it is granted.
//
// The sign-in goes through LAX's own Google app (integrations/
// oauth-clients.ts) or, for a user who registered one, their own. Google
// lets a "Desktop app" client redirect to 127.0.0.1 on any port, so neither
// needs a redirect address registered.
export const googleWorkspaceIntegration: IntegrationDeclaration = {
  id: "google-workspace",
  name: "Google",
  icon: "🟦",
  description: "Gmail, Google Calendar and Google Drive: read them all and send mail, plus whatever more you allow",
  category: "work",
  authType: "oauth2",
  authInstructions: [
    "Press Sign in with Google and approve in the browser tab that opens.",
    "",
    "To sign in through your own Google app instead (a Workspace admin, or before LAX's app is verified by Google):",
    "1. In console.cloud.google.com create a project, and enable the Gmail API, Google Calendar API and Google Drive API",
    "2. Under Google Auth Platform, set up the consent screen. With Google Workspace choose Internal; otherwise choose External, then press Publish app. Left in Testing, Google blocks every address you have not added under Audience, Test users, and signs you out every 7 days",
    "3. Under Clients, create a client of type Desktop app and copy its Client ID and Client secret",
    "4. Open Use your own Google app below, paste both, then Sign in with Google",
    "",
    "Several Google accounts can be signed in side by side: sign in again and choose another one. They all go through the same app.",
  ].join("\n"),
  baseUrl: "https://www.googleapis.com",
  moneyWrites: "none",
  docsUrl: "https://developers.google.com/workspace",
  credentials: [],
  endpoints: [
    { name: "Search Mail", method: "GET", path: "/gmail/v1/users/me/messages", description: "Find messages; returns ids to fetch one by one", params: { q: { type: "string", description: "Gmail search, e.g. from:alice newer_than:7d is:unread" }, maxResults: { type: "number", description: "Max results" } } },
    { name: "Read Message", method: "GET", path: "/gmail/v1/users/me/messages/{id}", description: "One message, with headers and body", params: { format: { type: "string", description: "full, metadata or raw" } } },
    { name: "Send Mail", method: "POST", path: "/gmail/v1/users/me/messages/send", description: "Send an email: { raw } is the whole RFC 2822 message (To, Subject, blank line, body), base64url-encoded", params: { raw: { type: "string", required: true, description: "base64url RFC 2822 message" } } },
    { name: "Organize Mail", method: "POST", path: "/gmail/v1/users/me/messages/{id}/modify", description: "Add or remove labels (archive: remove INBOX; mark read: remove UNREAD)", scopeOption: "gmail-organize", params: { addLabelIds: { type: "array", description: "Labels to add" }, removeLabelIds: { type: "array", description: "Labels to remove" } } },
    { name: "List Events", method: "GET", path: "/calendar/v3/calendars/primary/events", description: "Your calendar's events", params: { timeMin: { type: "string", description: "RFC 3339 start, e.g. 2026-12-01T00:00:00Z" }, timeMax: { type: "string", description: "RFC 3339 end" }, singleEvents: { type: "boolean", description: "true to expand repeats" }, orderBy: { type: "string", description: "startTime (with singleEvents)" } } },
    { name: "Add Event", method: "POST", path: "/calendar/v3/calendars/primary/events", description: "Create an event", scopeOption: "calendar-write", params: { summary: { type: "string", required: true, description: "Title" }, start: { type: "object", required: true, description: "{ dateTime, timeZone }" }, end: { type: "object", required: true, description: "{ dateTime, timeZone }" } } },
    { name: "Change Event", method: "PATCH", path: "/calendar/v3/calendars/primary/events/{eventId}", description: "Change an event", scopeOption: "calendar-write" },
    { name: "Find Files", method: "GET", path: "/drive/v3/files", description: "Search Drive", params: { q: { type: "string", description: "Drive query, e.g. name contains 'invoice' and trashed = false" }, fields: { type: "string", description: "e.g. files(id,name,mimeType,modifiedTime)" } } },
    { name: "Read File", method: "GET", path: "/drive/v3/files/{fileId}", description: "A file's content with alt=media; a Google Doc or Sheet through /export with mimeType=text/plain or text/csv", params: { alt: { type: "string", description: "media for the content" } } },
    { name: "Create File", method: "POST", path: "/upload/drive/v3/files", description: "Upload a new file (uploadType=multipart)", scopeOption: "drive-write" },
  ],
  headers: {},
  auth: {
    type: "oauth",
    client: "google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    revokeUrl: "https://oauth2.googleapis.com/revoke",
    clientId: "GOOGLE_OAUTH_CLIENT_ID",
    clientSecret: "GOOGLE_OAUTH_CLIENT_SECRET",
    refreshToken: "GOOGLE_REFRESH_TOKEN",
    accessToken: "GOOGLE_ACCESS_TOKEN",
    scopes: ["openid", "email", `${G}gmail.readonly`, `${G}gmail.send`, `${G}calendar.readonly`, `${G}drive.readonly`],
    options: [
      // IMAP and SMTP take a Google sign-in only with Google's whole-mailbox scope.
      { id: "mailbox", label: "Use its Gmail in the email tools and mail watching (Google calls this full access to your mail)", scopes: ["https://mail.google.com/"] },
      { id: "calendar-write", label: "Add and change calendar events", scopes: [`${G}calendar.events`] },
      { id: "drive-write", label: "Create files in Drive, and change the ones it created", scopes: [`${G}drive.file`] },
      { id: "gmail-organize", label: "Organize mail: labels, archive, mark read", scopes: [`${G}gmail.modify`] },
    ],
    // A refresh token comes only with offline access, and Google hands one
    // out again only when the consent screen is shown.
    // select_account: with one Google account in the browser, it would
    // otherwise go straight on with that one, and a second could never be added.
    authorizeParams: { access_type: "offline", prompt: "select_account consent", include_granted_scopes: "true" },
    manyAccounts: true,
    mail: { option: "mailbox", smtp: { host: "smtp.gmail.com", port: 465 }, imap: { host: "imap.gmail.com", port: 993 } },
    ownAppHelp: "If Google says Access blocked: your app is in Testing. At console.cloud.google.com/auth/audience add this address under Test users, or press Publish app, then sign in again.",
  },
  check: { path: "/gmail/v1/users/me/profile" },
  enabled: true,
  installed: false,
  builtin: true,
};
