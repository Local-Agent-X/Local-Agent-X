import { homedir } from "node:os";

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

const defaultLookup: SecretLookup = (name: string) => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("../secrets.js") as { getSecretsStoreSingleton?: () => { get(n: string): string | undefined } | null };
    const store = mod.getSecretsStoreSingleton?.();
    return store?.get(name);
  } catch {
    return undefined;
  }
};

let secretLookup: SecretLookup = defaultLookup;

/** Test seam: override the secret-resolution function. Pass `null` to reset. */
export function setSecretLookup(fn: SecretLookup | null): void {
  secretLookup = fn ?? defaultLookup;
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
    const v = lookupSecret(name);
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
