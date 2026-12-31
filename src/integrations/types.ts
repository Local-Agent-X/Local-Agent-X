import type { CredentialRequirement } from "../credentials/requirements.js";
import { toolsWhere } from "../tool-registry.js";

export type { CredentialRequirement };

export interface IntegrationEndpoint {
  name: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  description: string;
  params?: Record<string, { type: string; required?: boolean; description: string }>;
  /**
   * Which auth context the endpoint needs. DECLARED, never inferred from the
   * path. Absent means `"app"` — the endpoint is satisfied by whatever
   * credential the integration declares, which is how every endpoint behaved
   * before this field existed. `"user"` marks an endpoint that acts on a
   * signed-in person's own data and therefore needs a user-context OAuth2
   * grant: an app-level key provably cannot reach it.
   */
  authScope?: "app" | "user";
  /** For a sign-in integration: the `options` id the user must have granted
   *  for this endpoint to work (Calendar's create event needs "calendar-write").
   *  Absent: the default access covers it. Not offered to the agent otherwise. */
  scopeOption?: string;
}

/**
 * How the integration's traffic is actually carried. DECLARED, never inferred
 * from an empty baseUrl. Absent means `"http"` — reachable with the
 * `http_request` tool by joining a path onto `baseUrl`, which is how every
 * integration behaved before this field existed, so adding it narrows nothing
 * until a declaration opts in. `"smtp_imap"` marks an integration `http_request`
 * provably cannot carry: it has no HTTP base URL, and its "endpoints" are
 * smtp/imap pseudo-paths that only the tools that declare it can act on.
 */
export const NON_HTTP_TRANSPORTS = ["smtp_imap"] as const;
export type IntegrationTransport = "http" | (typeof NON_HTTP_TRANSPORTS)[number];

/**
 * The transport a config is stored and read under: the declared one when this
 * build knows it, `"http"` otherwise.
 *
 * Takes `unknown` deliberately. `transport` is typed, but a persisted
 * integrations.json is plain JSON nothing type-checks and POST /api/integrations
 * casts an arbitrary body into addIntegration() after validating only
 * id/name/baseUrl — so a value outside this union reaches the readers however
 * carefully the type is written. Degrading it to the shape every integration had
 * before the field existed is the same call the `endpoints` guard makes, for the
 * same reason: unindexable input reaching the transport lookup threw out of
 * getAgentContext() and killed the whole request. A known transport has tools
 * (types.test.ts holds every one to at least one).
 */
export function normalizeTransport(transport: unknown): IntegrationTransport {
  return (NON_HTTP_TRANSPORTS as readonly unknown[]).includes(transport) ? (transport as IntegrationTransport) : "http";
}

/**
 * The tools a non-HTTP transport is reached through — the rows that declare it
 * as their `transport`, in table order; empty for `"http"`. Declared rather
 * than inferred so the agent context can name a real interface instead of a
 * "Base URL:" line the integration cannot serve. It REPLACES that line, so it
 * is the model's only statement of what email can be reached with: naming
 * some of the tools is worse than naming none (a model told the interface is
 * {send, read, search} will not reach for email_read_message to open the mail
 * it just listed, nor email_folders to resolve a folder name it is guessing at).
 */
export function transportTools(transport: IntegrationTransport): string[] {
  return transport === "http" ? [] : toolsWhere((row) => row.transport === transport);
}

/** An integration's id as a connector: what a personal agent's switch names
 *  (connectors.ts). An MCP server is `mcp:<name>`. */
/** `account`: a further signed-in account's key (accounts.ts), a connector of
 *  its own, so signing in to one never hands it to an agent given another. */
export const integrationConnectorId = (integrationId: string, account = ""): string => `integration:${integrationId}${account ? `:${account}` : ""}`;
export const mcpConnectorId = (serverName: string): string => `mcp:${serverName}`;
/** A mailbox's connector: the first mailbox is the Email connector itself
 *  (`integration:email`); each further one is `integration:email:<id>`. */
export const mailboxConnectorId = (mailboxId: string): string =>
  mailboxId === "default" ? integrationConnectorId("email") : `${integrationConnectorId("email")}:${mailboxId}`;

/**
 * Where an integration's credential goes on every request: the one statement
 * Settings' Test and the agent's instructions are both built from. Before it,
 * every token went as `Authorization: Bearer`, which Discord (`Bot <token>`)
 * answers with 401.
 */
export type IntegrationAuth =
  /** One header; `value` names the credential as {{NAME}} inside whatever the
   *  service wants around it: "Bearer {{GITHUB_TOKEN}}", "Bot {{DISCORD_BOT_TOKEN}}". */
  | { type: "header"; header: string; value: string }
  /** An app token LAX gets from the service with a client ID and secret (the
   *  OAuth client-credentials grant) and keeps fresh in the vault as
   *  `accessToken`, sent as `Authorization: Bearer`. Spotify's and eBay's
   *  tokens last one and two hours, so a pasted one cannot work. Built-ins
   *  only (integrations/app-tokens.ts): the exchange sends a stored secret to
   *  `tokenUrl`, which a custom integration's author would choose. */
  | {
    type: "client_credentials"; tokenUrl: string; clientId: string; clientSecret: string; accessToken: string; scope?: string;
    /** Where the client ID and secret go on the exchange: a Basic header (the
     *  default, Spotify and eBay) or the form body (Shopify). */
    sendCredentials?: "basic" | "body";
    /** The header the token goes in, naming `accessToken` as {{NAME}}, when
     *  it is not `Authorization: Bearer` (Shopify's X-Shopify-Access-Token). */
    tokenHeader?: { header: string; value: string };
  }
  /** HTTP Basic: LAX keeps base64(username:password) in the vault as `encoded`
   *  and the agent sends `Authorization: Basic {{encoded}}` (Jira's email and
   *  API token, Twilio's account SID and auth token). Built-ins only. */
  | { type: "basic"; username: string; password: string; encoded: string }
  /** The user signs in at the service (OAuth authorization code with PKCE
   *  through a loopback redirect, integrations/oauth-signin.ts). LAX keeps the
   *  refresh token in the vault as `refreshToken` and renews `accessToken`
   *  from it, sent as `Authorization: Bearer`. The app it signs in through is
   *  the user's own when they stored one (`clientId`/`clientSecret` vault
   *  entries), else LAX's own app for `client` (integrations/oauth-clients.ts).
   *  `scopes` are always asked for; each of `options` is the user's to add.
   *  Built-ins only: the sign-in sends the app's ID and secret to `tokenUrl`. */
  | OAuthSignIn;

/** See IntegrationAuth's `oauth`. */
export interface OAuthSignIn {
  type: "oauth";
  /** LAX's own registered app for the service. Absent: LAX has none (a
   *  service that caps an app's users, or bills its owner per call), so the
   *  user signs in through their own. */
  client?: "google" | "microsoft";
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl?: string;
  clientId: string;
  /** The vault entry for the app's secret. Absent for a service whose desktop
   *  apps have none (a public client): PKCE alone proves the sign-in. */
  clientSecret?: string;
  /** The vault entry for what keeps the sign-in: the refresh token, or what
   *  `lasting` names instead. Its presence is what "signed in" means. */
  refreshToken: string;
  accessToken: string;
  scopes: string[];
  options?: OAuthScopeOption[];
  /** Several accounts can be signed in side by side (integrations/accounts.ts).
   *  Only for a service whose token answer says who signed in (an ID token). */
  manyAccounts?: true;
  /** The service's mail servers take this sign-in in place of a password, once
   *  `option` is granted: the account is then one of the user's mailboxes
   *  (tools/email-config.ts). Its token goes to these hosts and no other. */
  mail?: { option: string; smtp: { host: string; port: number }; imap: { host: string; port: number } };
  /** What to do when the service blocks a sign-in through the user's own app
   *  on a page of its own, which never comes back here to say so. */
  ownAppHelp?: string;
  authorizeParams?: Record<string, string>;
  /** false: the service takes no PKCE (Facebook's plain flow, Instagram,
   *  eBay), so none is sent; its code is useless without the app's secret. */
  pkce?: false;
  /** "basic": the app's ID and secret go in a Basic header on every token
   *  request (eBay). Absent: in the form. */
  sendCredentials?: "basic";
  /** "GET": the code is traded with a GET, the form as its query (Facebook). */
  tokenMethod?: "GET";
  /** How a service with no refresh token keeps the sign-in (meta-sign-in.ts).
   *  "instagram": a 60-day token that renews itself, kept as both
   *  `refreshToken` and `accessToken`. "facebook-page": a Page token that
   *  never expires, kept as `accessToken` (the agent acts as the Page), with
   *  the long-lived user token Disconnect revokes as `refreshToken`. */
  lasting?: "instagram" | "facebook-page";
  /** The redirect address the service matches against what its app
   *  registered. Absent: http://127.0.0.1:<any port>/ (Google). `host`
   *  "localhost" for a service whose app takes only that name (Microsoft);
   *  `path` when the registered address has one (Spotify's /callback); `port`
   *  when the service matches the port exactly too. */
  redirect?: { host?: "localhost"; path?: string; port?: number };
  /** The service accepts only an https redirect: the app registers the
   *  agentxos sign-in relay (integrations/signin-relay.ts), which forwards the
   *  browser to the loopback listener. `redirectName`: the credential sent as
   *  `redirect_uri` instead, for a service that names the registered address
   *  by an ID (eBay's RuName, whose accepted URL is the relay). Never with
   *  `redirect`. */
  relay?: { redirectName?: string };
  /** Where to read who signed in when the token answer has no ID token: a GET
   *  on the API (`path` under baseUrl, or a full https URL on another of the
   *  service's hosts) and the dotted field holding the name. */
  account?: { path: string; field: string };
  /** What LAX sends before the user signs in, if anything: an app token
   *  traded for the app's ID (`clientId`) and this secret (Spotify's catalog
   *  search), or a token the user pasted (X's read-only Bearer token). LAX
   *  keeps it as `accessToken` until a sign-in replaces it, so the agent's
   *  header is the same either way; an `authScope: "user"` endpoint waits for
   *  the sign-in. Absent: nothing works until the user signs in (Google). */
  withoutSignIn?:
    | { type: "client_credentials"; tokenUrl: string; clientSecret: string; scope?: string }
    | { type: "pasted"; token: string };
}

/** Access a user may add at sign-in, on top of an integration's defaults. */
export interface OAuthScopeOption {
  id: string;
  label: string;
  scopes: string[];
}

/** The one read Settings' Test makes to prove the credential works: no
 *  {placeholders}, nothing but the credential needed. */
export interface IntegrationCheck {
  path: string;
  query?: string;
  /** A JSON body, sent as a POST (Linear answers only GraphQL). */
  body?: string;
  /** For a service that answers a bad token with HTTP 200 (Slack, Cloudflare,
   *  GraphQL): the JSON field that must be present and truthy. */
  okField?: string;
}

/**
 * Which of a service's writes (any request but GET, HEAD and OPTIONS) spend or
 * move the user's money; each is asked about, whatever the profile
 * (integrations/money-writes.ts):
 *   none — nothing in its API does; what the plan bills for use is not a purchase
 *   all  — every one: it is a payment service
 *   a list — the calls that do. Each is a path from the host on, or a whole
 *            address when another of the service's hosts serves it; `POST `
 *            before it when its other writes don't spend. `*` is within one
 *            segment, `**` any number of them. It is the same call in every
 *            version of the API (`/v1/`, `/2026-07/`).
 *   graphql — the same for a GraphQL API: the path it is at, and the mutations
 *            that spend, by the vendor's own names
 *   params — for an API where the same address does many things, and what is
 *            set says which: a parameter that spends whatever it is set to
 *            ("any") or set to one of these, at any address. A body that can't
 *            be read may set one
 *   method — the parameter that names the method a request is really made as,
 *            whatever it is sent as (`GET …?method=post`)
 *   batch  — the parameter that carries a list of calls
 *            (`[{method, relative_url, body}]`), each judged as itself
 */
export type MoneyWrites = "none" | "all" | readonly string[] | {
  calls: readonly string[];
  graphql?: { path: string; mutations: readonly string[] };
  params?: Readonly<Record<string, "any" | readonly string[]>>;
  method?: string;
  batch?: string;
};

/** Where Settings' catalog files an integration. Required on every built-in
 *  (builtins/declarations.test.ts); a custom integration has none and is
 *  listed under Custom. */
export type IntegrationCategory = "developer" | "work" | "communication" | "commerce" | "media";

/**
 * A service that lives at the user's own address (their Shopify store, their
 * Atlassian site): the one value the user gives at setup, which fills
 * {{name}} in `baseUrl` and in a token exchange's `tokenUrl`. Not a secret:
 * it is kept with the integration's settings (registry.ts), never in the
 * vault, whose send-time judge would refuse it in a URL, and the agent is told
 * the resolved address. `pattern` must match the whole value; it is what keeps
 * the address on the service's own domain, whoever sets it up.
 */
export interface IntegrationSite {
  name: string;
  pattern: string;
}

/**
 * What an integration DECLARES. `credentials` is the full list of values the
 * integration needs — most services need one token, some (email) need several,
 * and the single-name field this replaced could only ever express the first.
 * The requirement type is the shared one from src/credentials/requirements.ts;
 * the integrations subsystem does not define its own.
 */
export interface IntegrationDeclaration {
  id: string;
  name: string;
  icon: string;
  description: string;
  category?: IntegrationCategory;
  authType: "oauth2" | "api_key" | "bearer_token" | "bot_token";
  authInstructions: string;
  baseUrl: string;
  docsUrl: string;
  /** Absent means `"http"`. See IntegrationTransport. */
  transport?: IntegrationTransport;
  credentials: CredentialRequirement[];
  scopes?: string[];
  endpoints: IntegrationEndpoint[];
  /** Headers every request carries besides the credential (an API version). */
  headers?: Record<string, string>;
  /** Required on every HTTP built-in (builtins/declarations.test.ts). A custom
   *  integration without one sends its primary credential as Bearer. */
  auth?: IntegrationAuth;
  /** Required on every HTTP built-in. */
  check?: IntegrationCheck;
  /** Required on every HTTP built-in; read off the built-ins only. */
  moneyWrites?: MoneyWrites;
  /** Built-ins only. Its `name` is also declared in `credentials` with
   *  `secret: false`, so the setup form asks for it. */
  site?: IntegrationSite;
  enabled: boolean;
  installed: boolean;
  builtin: boolean;
}

/**
 * A declaration as the rest of the app sees it. `secretName` is a DERIVED view
 * of the primary credential, not a second source of truth: the install /
 * uninstall / test route and the Settings modal each handle exactly one vault
 * entry, so they keep reading one name while the schema carries the list. The
 * registry is the only writer — see primaryCredentialName() in registry.ts.
 */
export interface IntegrationConfig extends IntegrationDeclaration {
  /** Derived from `credentials[0].name`. Never hand-declared. */
  secretName: string;
  /** The user's address for a `site` integration, as given at setup. */
  siteValue?: string;
  /** For a sign-in integration: who signed in (their email) and the `options`
   *  they granted, recorded at sign-in. */
  oauthAccount?: string;
  oauthOptions?: string[];
  /** The accounts signed in beside that first one (accounts.ts). */
  moreAccounts?: Array<{ key: string; account?: string; options: string[] }>;
}

/**
 * Whether the auth an integration declares can actually reach an endpoint.
 * Only `oauth2` carries a user-context grant, so it is the only auth type that
 * satisfies an `authScope: "user"` endpoint — the single-value types
 * (`api_key`, `bearer_token`, `bot_token`) are app credentials. An endpoint
 * that declares no scope is reachable by every auth type, so adding the field
 * to a declaration narrows nothing until that declaration opts in.
 */
export function canAuthTypeReach(
  authType: IntegrationDeclaration["authType"],
  endpoint: IntegrationEndpoint,
): boolean {
  if ((endpoint.authScope ?? "app") === "app") return true;
  return authType === "oauth2";
}
