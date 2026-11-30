/**
 * Where a remote MCP server's sign-in is kept: the encrypted vault
 * (src/secrets.ts), under names derived from the server's address and the
 * authorization server that issued them, so a sign-in belongs to one
 * (server URL, issuer) pair. For each pair: the access token, the refresh
 * token, a client secret the authorization server issued at registration
 * (if any), and a record of everything else (issuer, client id, token
 * endpoint, expiry), none of it secret.
 *
 * The names are the app's own (APP_HELD_SECRET_PREFIXES in secrets.ts): the
 * vault reaches them only through its appHeldVault(), which this module holds,
 * so no tool the agent holds lists, reads, writes or sends them, a sign-in is
 * only ever one this client kept, and a record is read only under the name its
 * own issuer hashes to. Only the MCP transport sends the access token, to its own server,
 * and only the refresh path sends the refresh token, to the token endpoint
 * stored with it. A server holds one sign-in at a time; saving one removes any
 * other issuer's.
 */
import { createHash } from "node:crypto";

import { getSecretsStoreSingleton, isAppHeldSecretName } from "../secrets.js";
import { sameMcpIssuer } from "./oauth-discovery.js";

/**
 * The vault calls this module makes: the sign-in's own names through the
 * vault's appHeldVault(), and the user's own secret an entry names
 * (auth.clientSecretRef) as any other caller reads it.
 */
export interface McpOAuthVault {
  get(name: string): string | undefined;
  set(name: string, value: string, meta?: { service?: string }): void;
  delete(name: string): boolean;
  namesWithPrefix(prefix: string): string[];
}

let vaultOverride: McpOAuthVault | null = null;

/** Test seam: the vault sign-ins are kept in. Pass null to use the process's own. */
export function setMcpOAuthVault(vault: McpOAuthVault | null): void {
  vaultOverride = vault;
}

/** The vault sign-ins are kept in, or null before it exists (nobody is signed in then). */
export function mcpOAuthVault(): McpOAuthVault | null {
  if (vaultOverride) return vaultOverride;
  const store = getSecretsStoreSingleton();
  if (!store) return null;
  const own = store.appHeldVault();
  return { ...own, get: (name) => (isAppHeldSecretName(name) ? own.get(name) : store.get(name)) };
}

/**
 * The client secret an entry names (auth.clientSecretRef): the user's own
 * secret. An app-held name is never one (remote-config.ts refuses it on save)
 * and reads as no secret here, so a hand-edited entry cannot send a sign-in's
 * token to a token endpoint as its client secret.
 */
export function configuredMcpClientSecret(vault: McpOAuthVault | null, ref: string | undefined): string | undefined {
  return ref && !isAppHeldSecretName(ref) ? vault?.get(ref) : undefined;
}

/** How the client proves itself at the token endpoint. */
export type McpTokenAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

/** What is kept about a sign-in besides its secrets. */
export interface McpOAuthRecord {
  serverUrl: string;
  issuer: string;
  resource: string;
  tokenEndpoint: string;
  clientId: string;
  tokenAuth: McpTokenAuthMethod;
  /** Whether the client was registered by this client (RFC 7591) rather than configured by the user. */
  registered: boolean;
  /** The redirect address the registered client was registered with. */
  redirectUri?: string;
  scope?: string;
  /** When the access token stops working (ms since the epoch); null when the server did not say. */
  expiresAt: number | null;
  /** When the access token was issued (ms since the epoch), so its renewal margin can be a share of its lifetime. */
  issuedAt?: number;
}

export interface McpOAuthSecrets {
  access?: string;
  refresh?: string;
  /** A client secret the authorization server issued at registration. */
  clientSecret?: string;
}

export interface McpOAuthSignIn extends McpOAuthSecrets {
  record: McpOAuthRecord;
}

const hash = (value: string, chars: number): string => createHash("sha256").update(value).digest("hex").slice(0, chars).toUpperCase();

/** Every vault name a server's sign-ins are kept under starts with this. */
export function mcpOAuthPrefix(serverUrl: string): string {
  return `MCP_OAUTH_${hash(serverUrl, 16)}_`;
}

function names(serverUrl: string, issuer: string): { record: string; access: string; refresh: string; clientSecret: string } {
  const base = `${mcpOAuthPrefix(serverUrl)}${hash(issuer, 8)}_`;
  return { record: `${base}RECORD`, access: `${base}ACCESS`, refresh: `${base}REFRESH`, clientSecret: `${base}CLIENT_SECRET` };
}

function readRecord(vault: McpOAuthVault, name: string, serverUrl: string): McpOAuthRecord | null {
  try {
    const record = JSON.parse(vault.get(name) ?? "") as McpOAuthRecord;
    return record && record.serverUrl === serverUrl && typeof record.issuer === "string" && typeof record.clientId === "string" ? record : null;
  } catch {
    return null;
  }
}

/** The server's sign-in, or null when there is none. */
export function loadMcpOAuth(vault: McpOAuthVault | null, serverUrl: string): McpOAuthSignIn | null {
  if (!vault) return null;
  for (const name of vault.namesWithPrefix(mcpOAuthPrefix(serverUrl))) {
    if (!name.endsWith("_RECORD")) continue;
    const record = readRecord(vault, name, serverUrl);
    if (!record) continue;
    const n = names(serverUrl, record.issuer);
    // Kept here only under the name its issuer hashes to: one under another name was not written by saveMcpOAuth.
    if (n.record !== name) continue;
    return { record, access: vault.get(n.access), refresh: vault.get(n.refresh), clientSecret: vault.get(n.clientSecret) };
  }
  return null;
}

/** Whether the server has a sign-in that can still give a token (an access or a refresh token). */
export function hasMcpOAuthTokens(vault: McpOAuthVault | null, serverUrl: string): boolean {
  const signIn = loadMcpOAuth(vault, serverUrl);
  return !!signIn && (!!signIn.access || !!signIn.refresh);
}

function setOrDelete(vault: McpOAuthVault, name: string, value: string | undefined, service: string): void {
  if (value) vault.set(name, value, { service });
  else vault.delete(name);
}

/**
 * Keeps a sign-in: its record and the secrets given (a secret left undefined
 * is removed). Any sign-in of the same server under another issuer goes first.
 */
export function saveMcpOAuth(vault: McpOAuthVault, record: McpOAuthRecord, secrets: McpOAuthSecrets): void {
  const n = names(record.serverUrl, record.issuer);
  const keep = new Set(Object.values(n));
  for (const name of vault.namesWithPrefix(mcpOAuthPrefix(record.serverUrl))) if (!keep.has(name)) vault.delete(name);
  const service = `MCP sign-in (${new URL(record.serverUrl).host})`;
  vault.set(n.record, JSON.stringify(record), { service });
  setOrDelete(vault, n.access, secrets.access, service);
  setOrDelete(vault, n.refresh, secrets.refresh, service);
  setOrDelete(vault, n.clientSecret, secrets.clientSecret, service);
}

/**
 * The server now sends sign-ins to `issuer`. A sign-in kept for another
 * issuer loses its refresh token and registered client secret, so a moved or
 * taken-over authorization server never receives a long-lived credential;
 * its access token, bound to the server itself, is kept until it expires.
 * Returns true when anything was dropped.
 */
export function bindMcpOAuthIssuer(vault: McpOAuthVault, serverUrl: string, issuer: string): boolean {
  const signIn = loadMcpOAuth(vault, serverUrl);
  if (!signIn || sameMcpIssuer(signIn.record.issuer, issuer)) return false;
  const n = names(serverUrl, signIn.record.issuer);
  const dropped = vault.delete(n.refresh);
  return vault.delete(n.clientSecret) || dropped;
}

/** Forgets the server's tokens (every issuer's), keeping nothing; a registration is forgotten with them. */
export function dropMcpOAuth(vault: McpOAuthVault | null, serverUrl: string): number {
  if (!vault) return 0;
  const all = vault.namesWithPrefix(mcpOAuthPrefix(serverUrl));
  for (const name of all) vault.delete(name);
  return all.length;
}

/** Forgets the tokens of the server's sign-in, keeping its record (its client registration) for the next sign-in. */
export function dropMcpOAuthTokens(vault: McpOAuthVault, serverUrl: string): void {
  const signIn = loadMcpOAuth(vault, serverUrl);
  if (!signIn) return;
  const n = names(serverUrl, signIn.record.issuer);
  vault.delete(n.access);
  vault.delete(n.refresh);
}
