import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getOrCreateMasterKey, type KeychainProvider } from "./keychain.js";
import { isEmailAddress, registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } from "./security/secrets/index.js";
import { deriveOrigin, decryptSecretsFile, encryptSecretsFile } from "./secrets-crypto.js";
import { atomicWriteFileSync } from "./util/json-store.js";
import { isPublicClientId } from "./integrations/public-client-ids.js";
import { getActivePreBlessedSecrets } from "./ops/pre-bless.js";
import { plannedForSession } from "./cron/job-secret-plan.js";
import { decideDestination, normalizeDestination, type DestinationDecision } from "./secret-destinations.js";
import {
  SECRETS_FILE_VERSION,
  type SecretEntry,
  type SecretMetadata,
  type SecretMetaView,
  type SecretsFileEntry,
  type SecretsFile,
} from "./secrets-types.js";

import { createLogger } from "./logger.js";
const logger = createLogger("secrets");

// Re-export the public surface so existing `./secrets.js` import paths stay
// identical after the crypto/type split.
export { deriveOrigin } from "./secrets-crypto.js";
export type { SecretMetadata, SecretMetaView } from "./secrets-types.js";

export { normalizeDestination } from "./secret-destinations.js";
export type { DestinationDecision } from "./secret-destinations.js";

/**
 * Canonical secret-name normalization: SCREAMING_SNAKE_CASE, non-alphanumerics
 * to underscore. The vault, the fill gate, and pre-bless seeding MUST all run a
 * name through this so a name written by one path is found by another — an
 * earlier seam bug silently fail-closed the pre-bless gate because two paths
 * disagreed on the key.
 */
export function normalizeSecretName(raw: string): string {
  return String(raw || "").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

/**
 * Name prefixes the app keeps under for its own use (a remote MCP server's
 * sign-in, mcp-client/oauth-tokens.ts; the token another Agent X issued this
 * machine at pairing, mcp-client/peer-pairing.ts). SecretsStore itself keeps them from
 * every other caller: its accessors (get, has, set, delete, rename, list,
 * getMeta, resolve, the destination ladder) treat such a name as absent and
 * refuse to write one, and only appHeldVault() reaches them, which only each
 * prefix's owner calls (secrets-app-held.test.ts pins who). So no tool or route
 * that takes a name the model chose can read, write, list or send one, a new
 * one included. The tools that name a secret also refuse such a name in words
 * (appHeldSecretRefusal). The user still sees them in Settings → Secrets.
 *
 * A name is app-held only in the exact shape its owner derives under the
 * prefix, so a secret the user saved under a natural name that happens to
 * start with one (MCP_OAUTH_CLIENT_SECRET) stays an ordinary secret.
 */
const APP_HELD_SECRET_SHAPES: Readonly<Record<string, RegExp>> = {
  // mcp-client/oauth-tokens.ts: MCP_OAUTH_<server hash>_<issuer hash>_<part>.
  MCP_OAUTH_: /^MCP_OAUTH_[0-9A-F]{16}_[0-9A-F]{8}_(?:RECORD|ACCESS|REFRESH|CLIENT_SECRET)$/,
  // mcp-client/peer-pairing.ts: LAX_PEER_<entry-name hash>, the token another Agent X issued this machine.
  LAX_PEER_: /^LAX_PEER_[0-9A-F]{16}$/,
};
export const APP_HELD_SECRET_PREFIXES: readonly string[] = Object.keys(APP_HELD_SECRET_SHAPES);

/** The calls an owner of app-held names makes (SecretsStore.appHeldVault); each refuses any other name. */
export interface AppHeldVault {
  get(name: string): string | undefined;
  set(name: string, value: string, meta?: { service?: string }): void;
  delete(name: string): boolean;
  namesWithPrefix(prefix: string): string[];
  list(): SecretMetaView[];
}

/** Whether a vault name is one the app keeps for itself: under an APP_HELD_SECRET_PREFIXES prefix, in its owner's derived shape. */
export function isAppHeldSecretName(name: string): boolean {
  const normalized = normalizeSecretName(name);
  return Object.values(APP_HELD_SECRET_SHAPES).some((shape) => shape.test(normalized));
}

/**
 * The app-held shapes as pattern sources, the same expressions
 * isAppHeldSecretName tests, for the Settings page, which must tell such a
 * name apart before it posts one (GET /api/secrets sends them). A name is
 * tested after normalizeSecretName.
 */
export function appHeldSecretShapeSources(): string[] {
  return Object.values(APP_HELD_SECRET_SHAPES).map((shape) => shape.source);
}

/** Why an agent-facing path may not use or write `name` (an app-held name), or undefined when it may. */
export function appHeldSecretRefusal(name: string): string | undefined {
  if (!isAppHeldSecretName(name)) return undefined;
  return `"${normalizeSecretName(name)}" is a name Local Agent X keeps for its own sign-ins (an MCP server's, or the key another Agent X issued this machine at pairing); the agent never uses, sends or writes it`;
}

export type SecretAvailabilityChange = { type: "available" | "deleted"; name: string };
type SecretsFileWriter = (
  path: string,
  data: string,
  opts: { encoding: BufferEncoding; mode: number },
) => void;

/**
 * Encrypted secrets store for API keys and tokens.
 * Secrets are AES-256-GCM encrypted at rest in ~/.lax/secrets.enc
 *
 * Master key is stored in the OS keychain (DPAPI on Windows, Keychain on macOS,
 * libsecret on Linux) rather than derived from machine identity. This means
 * even with full filesystem access, an attacker can't decrypt without the
 * user's OS login credentials.
 *
 * Fallback chain:
 * 1. Windows DPAPI (tied to Windows login)
 * 2. macOS Keychain (tied to macOS login)
 * 3. Linux libsecret (tied to desktop session)
 * 4. Machine-identity derivation (hostname+username+random salt) — last resort
 */

export class SecretsStore {
  private filePath: string;
  private key: Buffer;
  private secrets: Map<string, SecretEntry> = new Map();
  /**
   * Entries that failed to decrypt at load time. Held verbatim so save()
   * can write them BACK unchanged — preserving the ciphertext on disk in
   * case the user later restores the right master key (e.g. recovers
   * master.dpapi from backup) and reboots the server.
   *
   * Without this, any save() (triggered by `set` / `delete` / `approveDestination`
   * / `revokeDestinationApproval`) would silently overwrite undecryptable
   * entries with only the survivors — which is exactly the wipe pattern
   * that lost a user's API keys after the 2026-05-09 master-key rotation
   * incident documented in keychain.ts:217-228.
   */
  private quarantined: SecretsFileEntry[] = [];
  /** Set when secrets.enc is from a newer build than this one: the store reads
   *  as empty and refuses every save, so the file it cannot fully read is never
   *  rewritten without the fields it does not know. */
  private frozenVersion: number | null = null;
  private availabilityListeners = new Set<(change: SecretAvailabilityChange) => void>();
  public readonly keychainProvider: KeychainProvider;

  constructor(dataDir: string, private writeAtomic: SecretsFileWriter = atomicWriteFileSync) {
    mkdirSync(dataDir, { recursive: true });
    this.filePath = join(dataDir, "secrets.enc");
    const { key, provider } = getOrCreateMasterKey(dataDir);
    this.key = key;
    this.keychainProvider = provider;
    logger.info(`[secrets] Encryption key from: ${provider}`);
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;

    let raw: SecretsFile;
    try {
      raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as SecretsFile;
    } catch (e) {
      // File-level corruption — JSON parse fail. Distinct from per-entry
      // decrypt failure; nothing we can quarantine because we can't even
      // see the entries. Log loud and bail; save() won't be called until
      // a successful `set()`, which would still nuke the unparseable
      // file. That's a known tradeoff — if JSON is unparseable, the file
      // is effectively dead anyway.
      logger.error(`[secrets] CRITICAL: Failed to parse ${this.filePath}: ${(e as Error).message}. Existing secrets are unreadable. Restore from backup before adding new secrets or they will overwrite the file.`);
      return;
    }
    if (typeof raw.version !== "number" || raw.version > SECRETS_FILE_VERSION) {
      this.frozenVersion = typeof raw.version === "number" ? raw.version : -1;
      logger.error(
        `[secrets] ${this.filePath} is version ${String(raw.version)}; this build reads up to ${SECRETS_FILE_VERSION}. ` +
        `Leaving it untouched: no secret loads and nothing is saved until the app is updated or the file is restored.`,
      );
      return;
    }
    this.destinationSeedPending = raw.version === 1;

    const decrypted = decryptSecretsFile(raw, this.key);
    this.secrets = decrypted.secrets;
    // A failed entry stays quarantined so a later boot with the right master
    // key (restored from backup, OS keychain restored) lifts it.
    this.quarantined = decrypted.quarantined;
    // Register each plaintext with the known-secret-value registry so the
    // egress scanner / taint path / redactor match the user's ACTUAL secrets
    // the moment the store loads, not on first use. isSecretShaped gates inside
    // register(), so short/numeric values (ports, PINs) are skipped.
    for (const entry of this.secrets.values()) registerVaultValue(entry.name, entry.value);
    for (const failure of decrypted.failures) {
      logger.warn(`[secrets] decrypt failed for "${failure.name}" (added ${new Date(failure.addedAt).toISOString()}): ${failure.message} — quarantined, ciphertext preserved on disk`);
    }

    if (decrypted.failures.length > 0) {
      logger.error(
        `[secrets] CRITICAL: ${decrypted.failures.length} of ${raw.secrets.length} secrets failed to decrypt. ` +
        `Master key likely rotated since these entries were encrypted (see keychain.ts:217-228 for the May 2026 incident).\n` +
        `${this.quarantined.map(e => `  - ${e.name} (added ${new Date(e.addedAt).toISOString()})`).join("\n")}\n` +
        `Their ciphertext is preserved on disk and will be written back verbatim on the next save. ` +
        `If you have a backup of the matching master.dpapi / OS keychain entry, restore it and reboot. ` +
        `Otherwise the values are unrecoverable — re-add the secrets via the UI; the dead entries will be replaced.`,
      );
    } else {
      logger.info(`[secrets] Loaded ${this.secrets.size} secret${this.secrets.size === 1 ? "" : "s"}`);
    }
  }

  private save(
    secrets: ReadonlyMap<string, SecretEntry> = this.secrets,
    quarantined: readonly SecretsFileEntry[] = this.quarantined,
  ): void {
    if (this.frozenVersion !== null) {
      throw new Error(`The secrets file is version ${this.frozenVersion}, newer than this build reads (${SECRETS_FILE_VERSION}); update the app before changing secrets.`);
    }
    const data = encryptSecretsFile(secrets, quarantined, this.key);
    this.writeAtomic(this.filePath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  }

  /** Number of entries that failed to decrypt at load time and are being
   *  preserved on disk for possible future recovery. Surfaced for status
   *  UIs / health checks that want to warn the user "your secrets need
   *  attention" instead of silently looking fine. */
  quarantinedCount(): number {
    return this.quarantined.length;
  }

  /** Names of the quarantined entries — values stay encrypted, never
   *  exposed. Useful for surfacing "these specific secrets need to be
   *  re-added" in the UI. */
  quarantinedNames(): string[] {
    return this.quarantined.map(e => e.name);
  }

  /** The entry under `name`, unless it is app-held (APP_HELD_SECRET_PREFIXES): every general accessor reads through this. */
  private usable(name: string): SecretEntry | undefined {
    return isAppHeldSecretName(name) ? undefined : this.secrets.get(name);
  }

  /** Get a decrypted secret value by name. Returns undefined if not found, or app-held. */
  get(name: string): string | undefined {
    return this.usable(name)?.value;
  }

  /** Set or update a secret. Pass a SecretMetadata object (preferred) or a
   *  raw `service` string for backward compatibility with older callers.
   *  Throws for an app-held name: only appHeldVault() writes one. */
  set(name: string, value: string, meta?: SecretMetadata | string): void {
    const refused = appHeldSecretRefusal(name);
    if (refused) throw new Error(refused);
    this.write(name, value, meta);
  }

  private write(name: string, value: string, meta?: SecretMetadata | string): void {
    const existing = this.secrets.get(name);
    const metaObj: SecretMetadata = typeof meta === "string" ? { service: meta } : (meta || {});
    const url = metaObj.url ?? existing?.url;
    // A new login URL moves the secret to that site; the same URL keeps a capture's origin.
    const movedTo = metaObj.url !== undefined && metaObj.url !== existing?.url ? deriveOrigin(metaObj.url) : undefined;
    const origin = metaObj.origin ?? movedTo ?? existing?.origin ?? deriveOrigin(url);
    const nextSecrets = new Map(this.secrets);
    nextSecrets.set(name, {
      name,
      value,
      service: metaObj.service ?? existing?.service,
      account: metaObj.account ?? existing?.account,
      url,
      notes: metaObj.notes ?? existing?.notes,
      origin,
      createdBySession: metaObj.createdBySession ?? existing?.createdBySession,
      // A replaced secret keeps its destinations only on its own origin (ADR 0005).
      approvedDestinations: existing && existing.origin === origin ? existing.approvedDestinations : undefined,
      addedAt: existing?.addedAt || Date.now(),
      updatedAt: Date.now(),
    });
    const nextQuarantined = this.quarantined.filter((entry) => entry.name !== name);
    this.save(nextSecrets, nextQuarantined);
    this.secrets = nextSecrets;
    this.quarantined = nextQuarantined;
    // Name-only audit line (never the value): the vault's ground truth for
    // "did the save actually land" — a UI that misreports a rejected save
    // (the GEMINI_API_KEY ×5 incident) is caught by this line's absence.
    logger.info(`[secrets] set "${name}" (${existing ? "updated" : "new"}, ${this.secrets.size} total)`);
    if (existing) unregisterRedactedSecretValue(existing.value, vaultSecretSource(name));
    registerVaultValue(name, value);
    this.notifyAvailability({ type: "available", name });
  }

  /** Delete a secret by name. Returns true if it existed (live OR quarantined).
   *  Deleting a quarantined name is the user's explicit signal that the lost
   *  value is unrecoverable and they want the dead entry gone for good.
   *  An app-held name is never deleted here (false): only appHeldVault() does. */
  delete(name: string): boolean {
    return !isAppHeldSecretName(name) && this.remove(name);
  }

  private remove(name: string): boolean {
    const nextSecrets = new Map(this.secrets);
    const deletedValue = this.secrets.get(name)?.value;
    const liveExisted = nextSecrets.delete(name);
    const nextQuarantined = this.quarantined.filter(q => q.name !== name);
    const quarantineRemoved = nextQuarantined.length < this.quarantined.length;
    const existed = liveExisted || quarantineRemoved;
    if (existed) {
      this.save(nextSecrets, nextQuarantined);
      this.secrets = nextSecrets;
      this.quarantined = nextQuarantined;
      if (deletedValue !== undefined) unregisterRedactedSecretValue(deletedValue, vaultSecretSource(name));
      this.notifyAvailability({ type: "deleted", name });
    }
    return existed;
  }

  /** Give a secret a new name, keeping its value, its site and every
   *  destination it was approved for. Throws when there is no `from` or `to`
   *  is taken (a dead entry under that name counts: the user deletes it first). */
  rename(from: string, to: string): void {
    const refused = appHeldSecretRefusal(to);
    if (refused) throw new Error(refused);
    const entry = this.usable(from);
    if (!entry) throw new Error(`No secret named ${from}`);
    if (this.secrets.has(to) || this.quarantined.some((q) => q.name === to)) throw new Error(`A secret named ${to} already exists`);
    const nextSecrets = new Map(this.secrets);
    nextSecrets.delete(from);
    nextSecrets.set(to, { ...entry, name: to, updatedAt: Date.now() });
    this.save(nextSecrets);
    this.secrets = nextSecrets;
    logger.info(`[secrets] renamed "${from}" to "${to}"`);
    unregisterRedactedSecretValue(entry.value, vaultSecretSource(from));
    registerVaultValue(to, entry.value);
    this.notifyAvailability({ type: "deleted", name: from });
    this.notifyAvailability({ type: "available", name: to });
  }

  /** Check if a secret exists (an app-held one reads as absent). */
  has(name: string): boolean {
    return this.usable(name) !== undefined;
  }

  /**
   * The entries the app keeps for itself (APP_HELD_SECRET_PREFIXES), which no
   * other accessor reads, writes, lists or sends. Each call refuses any other
   * name: a read is undefined, a write throws. Only each prefix's owner calls
   * this (secrets-app-held.test.ts pins who).
   */
  appHeldVault(): AppHeldVault {
    const own = (name: string): boolean => isAppHeldSecretName(name);
    return {
      get: (name) => (own(name) ? this.secrets.get(name)?.value : undefined),
      set: (name, value, meta) => {
        if (!own(name)) throw new Error(`"${name}" is not a name the app keeps for itself`);
        this.write(name, value, meta);
      },
      delete: (name) => own(name) && this.remove(name),
      namesWithPrefix: (prefix) => [...this.secrets.keys()].filter((name) => own(name) && name.startsWith(prefix)),
      list: () => [...this.secrets.values()].filter((entry) => own(entry.name)).map(metaView),
    };
  }

  onAvailabilityChange(listener: (change: SecretAvailabilityChange) => void): () => void {
    this.availabilityListeners.add(listener);
    return () => this.availabilityListeners.delete(listener);
  }

  private notifyAvailability(change: SecretAvailabilityChange): void {
    for (const listener of this.availabilityListeners) {
      try { listener(change); } catch { logger.warn("[secrets] Availability listener failed"); }
    }
  }

  /** List all USABLE secret names and metadata (never exposes values).
   *  Quarantined entries (failed to decrypt at load) are excluded — the
   *  agent can't use them, so they shouldn't appear in agent-facing
   *  surfaces. UIs that want to surface "you have dead entries to clean
   *  up" should call `listQuarantined()` separately. App-held entries are
   *  left out (appHeldVault().list() has them). */
  list(): SecretMetaView[] {
    return Array.from(this.secrets.values()).filter((entry) => !isAppHeldSecretName(entry.name)).map(metaView);
  }

  /** List metadata for entries that failed to decrypt at load. The
   *  ciphertext is preserved on disk through save(), so a future boot
   *  with the right master key may rehabilitate them. The UI should
   *  show these in a distinct "needs attention" section so the user
   *  knows which secrets to re-add or recover. */
  listQuarantined(): SecretMetaView[] {
    return this.quarantined.map((entry) => metaView({ ...entry, approvedDestinations: entry.approvedDestinations ?? entry.approvedFills }));
  }

  /** Whether the stored value is an email address (a login name, not a
   *  credential), answered without handing the value out. */
  holdsEmailAddress(name: string): boolean {
    const value = this.usable(name)?.value;
    return !!value && isEmailAddress(value);
  }

  /** Read metadata for a single secret (never exposes the value). */
  getMeta(name: string): SecretMetaView | undefined {
    const e = this.usable(name);
    return e && metaView(e);
  }

  /** Record that the user approved sending a secret to a destination.
   *  No-op if already approved; persists on first approval. */
  approveDestination(name: string, destination: string): boolean {
    const entry = this.usable(name);
    const key = normalizeDestination(destination);
    if (!entry || !key) return false;
    if (!entry.approvedDestinations) entry.approvedDestinations = [];
    if (entry.approvedDestinations.some((a) => a.origin === key)) return true;
    entry.approvedDestinations.push({ origin: key, approvedAt: Date.now() });
    entry.updatedAt = Date.now();
    this.save();
    return true;
  }

  /** Record the site a secret saved without one belongs to: the first page the
   *  user approved filling it on. From then on the fill goes to that site and
   *  never another. A secret that already has a site keeps it; its approved
   *  destinations are kept either way. */
  bindToSite(name: string, origin: string): boolean {
    const entry = this.usable(name);
    const key = deriveOrigin(origin);
    if (!entry || !key || entry.origin) return false;
    entry.origin = key;
    entry.updatedAt = Date.now();
    this.save();
    return true;
  }

  /** Remove a destination from a secret's approved list. */
  revokeDestinationApproval(name: string, destination: string): boolean {
    const entry = this.usable(name);
    const kept = entry?.approvedDestinations?.filter((a) => a.origin !== normalizeDestination(destination)) ?? [];
    if (!entry?.approvedDestinations || kept.length === entry.approvedDestinations.length) return false;
    entry.approvedDestinations = kept;
    entry.updatedAt = Date.now();
    this.save();
    return true;
  }

  /** Whether the user approved sending a secret to a destination. */
  isDestinationApproved(name: string, destination: string): boolean {
    const key = normalizeDestination(destination);
    return !!key && !!this.usable(name)?.approvedDestinations?.some((a) => a.origin === key);
  }

  /** The ladder every emitter runs before a secret leaves the machine (ADR 0005); "ask" means the user decides.
   *  `exactOrigin`: the origin rung takes only the saved origin, never a host under it (the credential fill). */
  destinationDecision(name: string, destination: string, ctx: { sessionId?: string; exactOrigin?: boolean } = {}): DestinationDecision {
    const entry = this.usable(name);
    const key = normalizeDestination(destination);
    if (!entry || !key) return "ask";
    return decideDestination(entry, key, {
      sessionId: ctx.sessionId,
      exactOrigin: ctx.exactOrigin,
      preBlessed: getActivePreBlessedSecrets().has(name),
      planned: plannedForSession(ctx.sessionId, name, key),
    });
  }

  /** True once per install: the secrets file predates destination approvals
   *  (version 1), so bindings the user already set up (connector manifests)
   *  must be seeded as approved before the gate starts refusing them. */
  destinationSeedPending = false;

  markDestinationSeedDone(): void {
    this.destinationSeedPending = false;
    this.save();
  }

  /** Resolve {{SECRET_NAME}} placeholders in a string. Returns the resolved string. */
  resolve(input: string): string {
    return input.replace(/\{\{(\w+)\}\}/g, (_match, name) => {
      return this.get(name) || `{{${name}}}`;
    });
  }

  /** Get names of all {{SECRET_NAME}} placeholders that are missing from the store. */
  findMissing(input: string): string[] {
    const missing: string[] = [];
    const pattern = /\{\{(\w+)\}\}/g;
    let match;
    while ((match = pattern.exec(input)) !== null) {
      if (!this.has(match[1])) {
        missing.push(match[1]);
      }
    }
    return missing;
  }

  /** Zero the master key and clear all decrypted values from memory. */
  destroy(): void {
    this.key.fill(0);
    this.secrets.clear();
    this.availabilityListeners.clear();
  }
}

/**
 * Registers a vault value with the known-secret registry, which masks it out
 * of everything model-bound and refuses any request that carries it. An
 * app-held value is not registered: its owner masks it where it travels (an
 * MCP sign-in's tokens in that server's own transport), and no other path can
 * read it. Registering it would let the server that issued it pick text the
 * whole app then masks and refuses (a sign-in's record holds no secret at all).
 * A built-in sign-in's client ID is not registered either: the service shows
 * it in every sign-in address, so it is public (integrations/public-client-ids.ts).
 */
function registerVaultValue(name: string, value: string): void {
  if (isAppHeldSecretName(name)) return;
  if (isPublicClientId(name, value)) return;
  registerRedactedSecretValue(value, vaultSecretSource(name));
}

function metaView(e: Omit<SecretEntry, "value">): SecretMetaView {
  const { name, service, account, url, notes, origin, createdBySession, approvedDestinations, addedAt, updatedAt } = e;
  return { name, service, account, url, notes, origin, createdBySession, approvedDestinations, addedAt, updatedAt };
}

// Module-level singleton so modules that aren't built as factories (e.g.
// email-tools.ts) can read from the encrypted vault without needing to be
// re-wired. Same pattern as getRuntimeConfig() in config.ts.
let _secretsStoreSingleton: SecretsStore | null = null;
export function setSecretsStoreSingleton(store: SecretsStore): void {
  _secretsStoreSingleton = store;
}
export function getSecretsStoreSingleton(): SecretsStore | null {
  return _secretsStoreSingleton;
}

// Returns the process-wide SecretsStore, constructing it (and registering it
// as the singleton) on first call. Use this instead of `new SecretsStore(dir)`
// in code paths that may run before the server has booted the singleton —
// self-edit, auto-build judges, and any other subprocess entrypoint.
// Constructing a fresh SecretsStore each time hits the OS keychain on every
// call, which is what surfaced the "Keychain Not Found" GUI dialog cascade.
export function getOrInitSecretsStore(dataDir: string): SecretsStore {
  let store = _secretsStoreSingleton;
  if (!store) {
    store = new SecretsStore(dataDir);
    _secretsStoreSingleton = store;
  }
  return store;
}
