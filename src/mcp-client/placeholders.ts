import { homedir } from "node:os";

import { appHeldSecretRefusal, isAppHeldSecretName } from "../secrets.js";

import { isRemoteMcpServer, type MCPRemoteServerConfig, type MCPServerConfig, type MCPStdioServerConfig } from "./types.js";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

/**
 * Secret lookup is INJECTABLE so unit tests can drive it without booting
 * the real vault. Default delegates to the secrets-store singleton if it
 * exists; tests overwrite via `setSecretLookup` to drive deterministic
 * scenarios.
 *
 * Lazy delegation also handles bootstrap order — the MCP manager is
 * instantiated before the vault is guaranteed to exist (test envs, fresh
 * installs, CLI bootstrap). A missing vault yields `undefined` instead of
 * crashing the manager.
 */
type SecretLookup = (name: string) => string | undefined;
/** Whether the user's approvals let secret `name` go to `destination` (SecretsStore.destinationDecision, ADR 0005). */
type SecretDestinationCheck = (name: string, destination: string) => boolean;

interface VaultView {
  get(n: string): string | undefined;
  destinationDecision(n: string, destination: string): string;
}

function vault(): VaultView | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("../secrets.js") as { getSecretsStoreSingleton?: () => VaultView | null };
    return mod.getSecretsStoreSingleton?.() ?? null;
  } catch {
    return null;
  }
}

const defaultLookup: SecretLookup = (name: string) => vault()?.get(name);

// No vault, no approval: the check fails closed. An MCP server serves every
// session, so the ladder is asked with none, and a rung that needs one
// (this session's approval, a job's plan) never lets a value go.
const defaultDestinationCheck: SecretDestinationCheck = (name, destination) => {
  const store = vault();
  return !!store && store.destinationDecision(name, destination) !== "ask";
};

let secretLookup: SecretLookup = defaultLookup;
let destinationCheck: SecretDestinationCheck = defaultDestinationCheck;

/** Test seam: override the secret-resolution function. Pass `null` to reset. */
export function setSecretLookup(fn: SecretLookup | null): void {
  secretLookup = fn ?? defaultLookup;
}

/** Test seam: override the destination approval check. Pass `null` to reset. */
export function setSecretDestinationCheck(fn: SecretDestinationCheck | null): void {
  destinationCheck = fn ?? defaultDestinationCheck;
}

function lookupSecret(name: string): string | undefined {
  return secretLookup(name);
}

/**
 * Expand `${...}` placeholders in a config string. Supported forms:
 *   - `${HOME}` / `${USERPROFILE}` — OS home directory (portable across machines)
 *   - `${secret:NAME}` — read from the encrypted secrets vault
 *   - `~/` prefix — also expands to home directory
 *
 * Deliberately does NOT expand bare `$VAR` or `$(cmd)` — only the explicit
 * `${...}` form. This blocks shell-style injection from a config file an
 * attacker might tamper with: `command: "$(rm -rf /)"` would be passed
 * through verbatim, never evaluated.
 *
 * Returns the expanded string, a list of placeholders that couldn't be
 * resolved (e.g. `${secret:MISSING}` when the vault has no MISSING), and the
 * names of `${secret:...}` placeholders that DID resolve from the vault.
 * Callers use `missing` to decide whether to skip starting a server, and
 * `resolved` for provenance — a value that carried a vault secret is the
 * legitimate credential-injection channel and is exempt from the env
 * credential strip (whereas a raw inlined token is not).
 */
export function expandPlaceholders(input: string): { value: string; missing: string[]; resolved: string[] } {
  if (typeof input !== "string") return { value: input, missing: [], resolved: [] };
  let out = input;

  // 1. `~/` prefix → home dir (POSIX convention, also works on Windows).
  if (out.startsWith("~/") || out.startsWith("~\\")) {
    out = homedir() + out.slice(1);
  }

  // 2. ${HOME} / ${USERPROFILE} — OS home dir
  out = out.replace(/\$\{HOME\}/g, () => homedir());
  out = out.replace(/\$\{USERPROFILE\}/g, () => process.env.USERPROFILE || homedir());

  // 3. ${secret:NAME} — vault lookup.
  return secretRefsOnly(out);
}

/**
 * Only the `${secret:NAME}` references in `input`, from the vault. Anything
 * still missing after lookup is reported back via `missing`; the original
 * placeholder stays in the string so logs surface the unresolved name instead
 * of an empty value silently injected.
 */
function secretRefsOnly(input: string): { value: string; missing: string[]; resolved: string[] } {
  const missing: string[] = [];
  const resolved: string[] = [];
  const value = input.replace(/\$\{secret:([A-Z0-9_]+)\}/g, (match, name: string) => {
    // The app's own names (an MCP sign-in) never resolve into a server's config: they read as missing.
    const v = isAppHeldSecretName(name) ? undefined : lookupSecret(name);
    if (v) { resolved.push(name); return v; }
    missing.push(name);
    return match;
  });
  return { value, missing, resolved };
}

/**
 * Expands every value of `record`, collecting unresolved names into `missing`;
 * `secretKeys` are the keys whose value carried a vault secret. `expand` is
 * how one value expands (every placeholder unless told otherwise).
 */
function expandRecord(
  record: Record<string, string> | undefined, missing: string[], expand: typeof expandPlaceholders = expandPlaceholders,
): { values: Record<string, string>; secretKeys: string[] } {
  const values: Record<string, string> = {};
  const secretKeys: string[] = [];
  for (const [k, v] of Object.entries(record || {})) {
    const r = expand(v);
    missing.push(...r.missing);
    if (r.resolved.length > 0) secretKeys.push(k);
    values[k] = r.value;
  }
  return { values, secretKeys };
}

/**
 * The entry as it is connected: placeholders expanded wherever a value goes
 * to the server. A stdio entry expands its command, args and env; a remote
 * entry only the `${secret:NAME}` references in its headers (its url is used
 * as written, so a status row or an approval card can show it without ever
 * holding a secret). A remote header never expands `${HOME}`, `${USERPROFILE}`
 * or `~/`: they would send this machine's user name and folder layout to a
 * server elsewhere, and nothing on the card says so.
 */
export function expandPlaceholdersDeep(config: MCPStdioServerConfig): { config: MCPStdioServerConfig; missing: string[]; secretEnvKeys: string[] };
export function expandPlaceholdersDeep(config: MCPRemoteServerConfig): { config: MCPRemoteServerConfig; missing: string[]; secretEnvKeys: string[] };
export function expandPlaceholdersDeep(config: MCPServerConfig): { config: MCPServerConfig; missing: string[]; secretEnvKeys: string[] };
export function expandPlaceholdersDeep(
  config: MCPServerConfig,
): { config: MCPServerConfig; missing: string[]; secretEnvKeys: string[] } {
  const allMissing: string[] = [];
  if (isRemoteMcpServer(config)) {
    const headers = expandRecord(config.headers, allMissing, secretRefsOnly);
    return { config: { ...config, headers: headers.values }, missing: Array.from(new Set(allMissing)), secretEnvKeys: [] };
  }
  const args = (config.args || []).map(a => {
    const r = expandPlaceholders(a);
    allMissing.push(...r.missing);
    return r.value;
  });
  // Env keys whose value carried a vault `${secret:...}` — the legitimate
  // credential-injection channel. These are exempt from the env credential
  // strip in buildMcpChildEnv; a raw inlined token (no ${secret:}) is not.
  const { values: env, secretKeys: secretEnvKeys } = expandRecord(config.env, allMissing);
  const cmd = expandPlaceholders(config.command);
  allMissing.push(...cmd.missing);
  return {
    config: { ...config, command: cmd.value, args, env },
    missing: Array.from(new Set(allMissing)),
    secretEnvKeys,
  };
}

/** A remote server's header names a saved secret the user has not approved for its address. */
export class McpSecretNeedsApproval extends Error {
  constructor(readonly secretNames: readonly string[], readonly host: string) {
    super(`needs your approval to send ${secretNames.join(", ")} to ${host}. Approve that address for the secret in Settings → Secrets, then reconnect.`);
    this.name = "McpSecretNeedsApproval";
  }
}

const SECRET_REF_RE = /\$\{secret:([A-Z0-9_]+)\}/g;
/** A `${...}` reference: a pointer, never a secret. */
const PLACEHOLDER_REF_RE = /(\$\{[^}]+\})/;
/** A literal word this long could be a token; a shorter one ("Bearer", "Token") is a scheme or a label. */
export const LITERAL_TOKEN_MIN = 8;

/** A configured value split on its `${...}` references: literal text at the even indexes, the references at the odd ones. */
export function splitPlaceholderRefs(value: string): string[] {
  return value.split(PLACEHOLDER_REF_RE);
}

/**
 * The literal text in a remote server's headers that could be a credential
 * someone pasted in instead of a `${secret:NAME}` reference, by the rule
 * Settings masks them with (server-status.ts): a value with no reference,
 * whole, and every literal word of LITERAL_TOKEN_MIN or more characters
 * outside the references. A whole value shorter than that (`2`, `json`) is
 * left out: masked out of every reply, it would garble ordinary text.
 */
function literalHeaderValues(headers: Record<string, string> | undefined): string[] {
  const out = new Set<string>();
  for (const value of Object.values(headers || {})) {
    const parts = splitPlaceholderRefs(value);
    if (parts.length === 1 && value.length >= LITERAL_TOKEN_MIN) out.add(value);
    parts.forEach((part, i) => {
      if (i % 2 === 0) for (const word of part.match(/\S+/g) ?? []) if (word.length >= LITERAL_TOKEN_MIN) out.add(word);
    });
  }
  return [...out];
}

/**
 * A remote server's headers as they are sent to `destination`, resolved at
 * the moment of sending: only `${secret:NAME}` references expand (as in
 * expandPlaceholdersDeep), and only for a secret the user's approvals let go
 * to that address. Throws McpSecretNeedsApproval naming every saved secret
 * not approved there, or an Error naming a missing one; neither carries a
 * value. `approvedSecretValues` are the values that went in, for the
 * send-time judge; they and `literalValues` (literalHeaderValues) are what the
 * transport masks out of everything the server sends back and every error.
 */
export function resolveRemoteHeadersForSend(
  headers: Record<string, string> | undefined, destination: string,
): { headers: Record<string, string>; approvedSecretValues: string[]; literalValues: string[] } {
  const named = new Set<string>();
  for (const value of Object.values(headers || {})) for (const m of value.matchAll(SECRET_REF_RE)) named.add(m[1]);
  const appHeld = [...named].map(appHeldSecretRefusal).find(Boolean);
  if (appHeld) throw new Error(`cannot send that header: ${appHeld}. Sign in to the server from its row in Settings instead.`);
  let host = destination;
  try { host = new URL(destination).host; } catch { /* the transport refuses an unparseable address */ }
  const refused = [...named].filter(name => secretLookup(name) && !destinationCheck(name, destination));
  if (refused.length > 0) throw new McpSecretNeedsApproval(refused, host);
  const missing: string[] = [];
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const r = secretRefsOnly(value);
    missing.push(...r.missing);
    out[key] = r.value;
  }
  if (missing.length > 0) throw new Error(`missing secret(s): ${[...new Set(missing)].join(", ")}. Add it in Settings → Secrets.`);
  const approvedSecretValues = [...named].map(name => secretLookup(name)).filter((v): v is string => !!v);
  return { headers: out, approvedSecretValues, literalValues: literalHeaderValues(headers) };
}
