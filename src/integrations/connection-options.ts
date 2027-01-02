/**
 * Every way this copy of LAX can connect a service, and where each stands now.
 *
 * The agent's prompt lists what is already connected (registry.ts
 * getAgentContext) and nothing about the rest. Asked to connect a Gmail
 * account it went down the one route it knew, an app password, while Settings
 * offered Sign in with Google; shown that screen, it told the user to press a
 * button that could not work in that copy (2026-12-31). So the routes are read
 * from what Settings itself is built from: the integration declarations, the
 * mailboxes, the chat channels, the MCP server catalog and the model providers.
 *
 * It reads names and states only, never a credential's value, and connects
 * nothing.
 */
import { signInLabel } from "../auth/sign-in-notice.js";
import { getRuntimeConfig } from "../config.js";
import { isRequiredRequirement } from "../credentials/requirements.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
import { MCPManager } from "../mcp-client/index.js";
import { MCP_SERVER_CATALOG, type MCPCatalogEntry } from "../mcp-client/catalog.js";
import { botChannelNextStep } from "../messaging-bridge/next-step.js";
import { PROVIDERS, type ProviderMeta } from "../providers/registry.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { getMessagingBridge, getMessagingChannelDefinition, messagingChannelIds, type MessagingChannelId } from "../session/channel-registry.js";
import { listMailboxes, ownsEmailConfig } from "../tools/email-config.js";
import { accountsOf, type SignInAccount } from "./accounts.js";
import { accountName } from "./auth.js";
import { laxOAuthClient } from "./oauth-clients.js";
import { activeIntegrationRegistry } from "./registry.js";
import type { IntegrationConfig, OAuthSignIn } from "./types.js";

export type RouteState = "connected" | "ready" | "blocked";

export interface ConnectionRoute {
  kind: "integration" | "chat channel" | "MCP server" | "model provider";
  name: string;
  /** What connecting it gives. */
  about: string;
  /** `ready`: the user can do it now. `blocked`: something has to exist first. */
  state: RouteState;
  /** The state in a sentence: who is connected, or what is missing. */
  status: string;
  /** Where the user does it, or the tool that does. */
  where: string;
  /** The steps Settings shows, when it has any. */
  steps?: string;
}

/** Only the user can start a sign-in; the agent can put the button in front of them. */
const CHAT_BUTTON = "request_sign_in shows it here in the chat";

type HasSecret = (name: string) => boolean;

const INTEGRATIONS_TAB = "Settings → Tools & Integrations";

/** The names a route's values are read under. A value saved under any other
 *  name is never found: a Google app's ID and secret saved as NUTRISHOP_… left
 *  the owner told to type both into Settings again (2026-12-31). */
function savedAs(names: readonly string[]): string {
  return `Saved from the chat (request_secrets), ${names.length > 1 ? "they count" : "it counts"} only under exactly ${names.join(" and ")}. Already in the vault under another name? The user renames it in Settings → Secrets; nothing is typed again.`;
}

/** Accounts whose mail the email tools and mail watching cannot use yet, and
 *  what the user ticks for it. */
function mailLeftOut(auth: OAuthSignIn, accounts: readonly SignInAccount[]): string {
  const { mail } = auth;
  const without = mail ? accounts.filter((account) => !account.options.includes(mail.option)) : [];
  if (without.length === 0) return "";
  const box = auth.options?.find((option) => option.id === mail?.option)?.label;
  return ` Not in the email tools or mail watching: ${without.map(accountName).join(", ")}. For that the user signs in to it again with "${box}" ticked.`;
}

/** What the user is told if the service blocks their own app, and how many
 *  accounts the sign-in holds. */
function signInNotes(auth: OAuthSignIn, ownApp: boolean): string {
  const holds = auth.manyAccounts ? "It holds several accounts side by side." : "It holds one account at a time.";
  return ownApp && auth.ownAppHelp ? `${holds} ${auth.ownAppHelp}` : holds;
}

function signInRoute(integration: IntegrationConfig, auth: OAuthSignIn, connected: boolean, has: HasSecret): Pick<ConnectionRoute, "state" | "status"> {
  const accounts = accountsOf(integration, has);
  const ownApp = has(auth.clientId) && (!auth.clientSecret || has(auth.clientSecret));
  if (accounts.length > 0) {
    const who = accounts.flatMap((account) => (account.account ? [account.account] : [])).join(", ");
    return { state: "connected", status: `Signed in${who ? ` as ${who}` : ""}. ${signInNotes(auth, ownApp)} ${auth.manyAccounts ? `Signing in to another adds it: ${CHAT_BUTTON}.` : "Signing in to another replaces it."}${mailLeftOut(auth, accounts)}` };
  }
  if (ownApp || laxOAuthClient(auth)) {
    return { state: "ready", status: `Nobody is signed in${connected ? " (the part that needs no sign-in works)" : ""}. The user presses the sign-in button${ownApp ? ", through their own app" : ""}: ${CHAT_BUTTON}. ${signInNotes(auth, ownApp)}` };
  }
  return {
    state: "blocked",
    status: `The sign-in button cannot work yet: this copy of LAX has no app of its own registered with the service, so the user must first make their own (the steps for using your own app, below). ${savedAs([auth.clientId, ...(auth.clientSecret ? [auth.clientSecret] : [])])} Then the user presses the sign-in button: ${CHAT_BUTTON}. ${signInNotes(auth, true)}`,
  };
}

function keyRoute(integration: IntegrationConfig, connected: boolean, has: HasSecret): Pick<ConnectionRoute, "state" | "status"> {
  if (connected) return { state: "connected", status: "Connected." };
  const needs = integration.credentials.filter((c) => isRequiredRequirement(c) && !has(c.name));
  return { state: "ready", status: needs.length > 0 ? `Not connected. Needs: ${needs.map((c) => c.description ?? c.name).join("; ")}. ${savedAs(needs.map((c) => c.name))}` : "Its key is saved; the user finishes the setup." };
}

function emailStatus(): Pick<ConnectionRoute, "state" | "status"> {
  const mailboxes = listMailboxes();
  if (mailboxes.length === 0) return { state: "ready", status: "No mailbox is set up. It holds several side by side." };
  return { state: "connected", status: `Set up: ${mailboxes.map((m) => `${m.label} (${m.addresses.join(", ")})`).join("; ")}. Another can be added beside ${mailboxes.length === 1 ? "it" : "them"}.` };
}

function integrationRoute(integration: IntegrationConfig, connected: boolean, has: HasSecret): ConnectionRoute {
  const email = ownsEmailConfig(integration);
  const at = email ? emailStatus()
    : integration.auth?.type === "oauth" ? signInRoute(integration, integration.auth, connected, has)
      : keyRoute(integration, connected, has);
  return {
    kind: "integration", name: integration.name, about: integration.description, ...at,
    where: `${INTEGRATIONS_TAB}, the ${integration.name} card${email ? ", or here in the chat with email_setup" : ""}`,
    steps: integration.authInstructions,
  };
}

async function channelRoute(id: MessagingChannelId, has: HasSecret): Promise<ConnectionRoute> {
  const { displayName, tokenSecret, appTokenSecret } = getMessagingChannelDefinition(id);
  const base = { kind: "chat channel" as const, name: displayName, about: `Chat with this agent from ${displayName}`, where: `Settings → Communication → ${displayName}` };
  if (id === "whatsapp") {
    const linked = (await getMessagingBridge(id)?.getStatus())?.state === "connected";
    return { ...base, state: linked ? "connected" : "ready", status: linked ? "Linked." : "Not linked. POST /api/whatsapp/connect (http_request, on this app) starts it, or the user does there; then they scan the QR code with WhatsApp on their phone." };
  }
  const status = getMessagingBridge(id)?.getStatus();
  if (!status) return { ...base, state: "blocked", status: `${displayName} is not running in this server.` };
  const hasToken = [tokenSecret, appTokenSecret].every((name) => name === null || has(name));
  // A bot nobody owns yet, or that is in no server, is signed in and still not set up.
  const usable = status.state === "connected" && status.inServer !== false && status.allowedChatIds.length > 0;
  return {
    ...base, state: usable ? "connected" : "ready", status: botChannelNextStep(displayName, status, hasToken),
    where: `${base.where} (the user's to do); GET /api/bot-channels/${id}/status on this app has the live state and any link named above`,
  };
}

function mcpRoute(entry: MCPCatalogEntry, has: HasSecret): ConnectionRoute {
  const missing = entry.requiredSecrets.filter((name) => !has(name));
  const signIn = entry.kind === "remote" && entry.auth === "oauth" ? " The user then signs in from its row in Settings." : "";
  return {
    kind: "MCP server", name: entry.label, about: entry.description, state: "ready",
    status: `Not added.${missing.length > 0 ? ` Needs ${missing.join(", ")} in the vault.` : ""}${signIn}`,
    where: `mcp_add_server({ catalogId: "${entry.id}" }), which asks the user, or ${INTEGRATIONS_TAB} → MCP servers`,
  };
}

function providerRoute(provider: ProviderMeta, connected: boolean): ConnectionRoute {
  const label = signInLabel(provider.id);
  const places = [
    ...(label ? ["sign in at Settings → AI & Models"] : []),
    ...(provider.envKey ? [`save its key as ${provider.envKey} (request_secret)`] : []),
  ];
  return {
    kind: "model provider", name: provider.label, about: `Run this agent on ${label ?? provider.label}`,
    state: connected ? "connected" : "ready",
    status: connected ? "Set up." : "Not set up.",
    where: places.length > 0 ? `${places.join(", or ")}; then pick it in Settings → AI & Models` : "Settings → AI & Models",
  };
}

/** Every route, as things stand now. */
export async function connectionRoutes(): Promise<ConnectionRoute[]> {
  const store = getSecretsStoreSingleton();
  const has: HasSecret = (name) => store?.has(name) ?? false;
  const registry = activeIntegrationRegistry();
  const connected = new Set(registry?.connected().map((integration) => integration.id));
  const configOpenAIKey = getRuntimeConfig().openaiApiKey;
  return [
    ...(registry?.list() ?? []).map((integration) => integrationRoute(integration, connected.has(integration.id), has)),
    ...await Promise.all(messagingChannelIds().map((id) => channelRoute(id, has))),
    ...MCPManager.getInstance().listServers().map((server): ConnectionRoute => ({
      kind: "MCP server", name: server.name, about: `An added MCP server, ${server.toolCount} tools`, state: server.connected ? "connected" : "blocked",
      status: server.connected ? "Connected." : "Added, not connected.", where: `${INTEGRATIONS_TAB} → MCP servers`,
    })),
    ...MCP_SERVER_CATALOG.map((entry) => mcpRoute(entry, has)),
    ...Object.values(PROVIDERS).map((provider) => providerRoute(provider, store ? provider.auth.hasCredential({ secretsStore: store, configOpenAIKey }) : false)),
  ];
}

const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0);
/** Words of a request that say nothing about which service is meant. */
const SAYS_NO_SERVICE = new Set(["a", "an", "the", "my", "your", "our", "to", "and", "or", "for", "of", "with", "in", "on", "it", "you", "account", "accounts", "connect", "connecting", "connection", "setup", "set", "up", "app", "service", "server", "mcp", "api", "sign", "key", "login"]);

/** The routes that name what was asked for, the closest first. */
export function routesFor(service: string, routes: readonly ConnectionRoute[]): ConnectionRoute[] {
  const asked = words(service).filter((word) => !SAYS_NO_SERVICE.has(word));
  const matches = (route: ConnectionRoute): number => {
    const named = new Set(words(`${route.name} ${route.about}`));
    return asked.filter((word) => named.has(word)).length;
  };
  return routes.map((route) => ({ route, score: matches(route) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ route }) => route);
}

const STATE_WORDS: Record<RouteState, string> = { connected: "CONNECTED", ready: "NOT CONNECTED, can be done now", blocked: "NOT READY" };

function described(route: ConnectionRoute): string {
  return [
    `## ${route.name} (${route.kind}): ${STATE_WORDS[route.state]}`,
    route.about,
    `Now: ${route.status}`,
    `Where: ${route.where}`,
    ...(route.steps && route.state !== "connected" ? [`Steps Settings shows:\n${route.steps}`] : []),
  ].join("\n");
}

function overview(routes: readonly ConnectionRoute[]): string {
  const kinds = [...new Set(routes.map((route) => route.kind))];
  return kinds.map((kind) => {
    const names = routes.filter((route) => route.kind === kind).map((route) => (route.state === "connected" ? `${route.name} (connected)` : route.name));
    return `${kind}: ${names.join(", ")}`;
  }).join("\n");
}

const LOCAL_ONLY_NOTE = "Local-only mode is on, so nothing outside this computer can be reached until the user turns it off in Settings → Security.\n\n";

/** The answer connection_options gives. */
export function describeConnectionOptions(service: string, routes: readonly ConnectionRoute[]): string {
  const note = isLocalOnlyMode() ? LOCAL_ONLY_NOTE : "";
  if (!service.trim()) return `${note}Everything this copy of LAX can connect. Name one for its steps and state.\n\n${overview(routes)}`;
  const found = routesFor(service, routes);
  if (found.length === 0) {
    return `${note}Nothing built in names "${service}". What there is:\n\n${overview(routes)}\n\n` +
      `A service with an API can still be added: as a custom integration (${INTEGRATIONS_TAB}), as an MCP server if it runs one (mcp_add_server), or for an app you build with connector_create.`;
  }
  const choice = found.length > 1
    ? "More than one entry matches. Where two of them would do what the user wants, tell them the difference in a sentence each (what it needs from them, what it gives) and let them pick before starting either.\n\n"
    : "";
  return `${note}${choice}${found.map(described).join("\n\n")}`;
}
