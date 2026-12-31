import { resolve } from "node:path";
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { getLaxDir } from "../lax-data-dir.js";
import { getSecretsStoreSingleton } from "../secrets.js";

// Load email config from ~/.lax/email.json (set via Connected APIs UI) or env vars.
//
// The file holds one mailbox at its top level (the "default" one, as it always
// has) and any others under `mailboxes`, keyed by id. Each extra mailbox has
// the same non-secret keys; its passwords are vault entries of its own
// (mailboxPasswordName), never another mailbox's and never the environment.
function readEmailFile(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(getLaxDir(), "email.json"), "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

/** The default mailbox's keys: the file's top-level string values. */
function loadEmailJson(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(readEmailFile())) if (typeof value === "string") out[key] = value;
  return out;
}

/** The mailbox every caller that names none uses: the one email always had. */
export const DEFAULT_MAILBOX = "default";

const MAILBOX_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** The extra mailboxes, each as its string keys plus `label`. */
function storedMailboxes(): Record<string, Record<string, string>> {
  const raw = readEmailFile().mailboxes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (id === DEFAULT_MAILBOX || !MAILBOX_ID.test(id) || !entry || typeof entry !== "object") continue;
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) if (typeof value === "string") fields[key] = value;
    out[id] = fields;
  }
  return out;
}

/** The vault entry an extra mailbox's SMTP or IMAP password is stored under
 *  when Settings saves it. */
export function mailboxPasswordName(mailboxId: string, kind: "SMTP" | "IMAP"): string {
  return `EMAIL_${mailboxId.toUpperCase().replace(/-/g, "_")}_${kind}_PASS`;
}

/** The vault entry an extra mailbox reads its password from: the one
 *  email_setup pointed it at (an entry the user already had, approved for the
 *  mail host there), or the one Settings stores it under. */
function extraPasswordName(mailboxId: string, kind: "SMTP" | "IMAP"): string {
  return storedMailboxes()[mailboxId]?.[`${kind}_PASS_SECRET`]?.trim() || mailboxPasswordName(mailboxId, kind);
}

export function vault(key: string): string | undefined {
  // Read from the encrypted secrets vault (AES-256-GCM, DPAPI-protected key).
  // Used for the SMTP/IMAP password so it never sits plaintext in email.json.
  // Non-secret config (host/user/from) stays in email.json.
  //
  // This MUST be a static ESM import of ../secrets.js. It used to be a
  // createRequire() load, which silently broke every password lookup in the
  // dev server: `_secretsStoreSingleton` is a module-level variable, and a
  // createRequire() load is a SEPARATE module instance from the ESM graph, so
  // bootstrap set the singleton on one instance while this read the other and
  // got null forever. The symptom was email_setup reporting "Secret 'SMTP_PASS'
  // is not in the vault" seconds after the secret was saved successfully.
  return getSecretsStoreSingleton()?.get(key);
}

/** Resolve which secret name holds the SMTP password.
 *  Lets users reuse an existing secret (e.g. one they saved as `FASTMAIL`)
 *  instead of forcing it to be renamed `SMTP_PASS`. Defaults preserve
 *  backward-compat for setups that already store under SMTP_PASS. */
function resolvePasswordSecretName(kind: "SMTP" | "IMAP"): string {
  const json = loadEmailJson();
  const configured = json[`${kind}_PASS_SECRET`];
  if (configured && configured.trim()) return configured.trim();
  return `${kind}_PASS`;
}

/** The vault names email reads its passwords under, every mailbox's. Email
 *  finds them by name, so none can be renamed out from under it. */
export function emailPasswordSecretNames(): string[] {
  return [...new Set([DEFAULT_MAILBOX, ...Object.keys(storedMailboxes())].flatMap(mailboxPasswordSecretNames))];
}

/** The vault names one mailbox reads its passwords under: none for one that
 *  signs in instead, whose token is never handed out with the mailbox. */
export function mailboxPasswordSecretNames(mailboxId: string): string[] {
  if (mailboxSignIn(mailboxId)) return [];
  return mailboxId === DEFAULT_MAILBOX
    ? [resolvePasswordSecretName("SMTP"), resolvePasswordSecretName("IMAP")]
    : [extraPasswordName(mailboxId, "SMTP"), extraPasswordName(mailboxId, "IMAP")];
}

/** The sign-in an extra mailbox logs in with in place of a password: the vault
 *  name its access token is kept under (integrations/accounts.ts). Only
 *  syncSignInMailbox writes it. */
export function mailboxSignIn(mailboxId: string): string | undefined {
  return mailboxId === DEFAULT_MAILBOX ? undefined : storedMailboxes()[mailboxId]?.SIGN_IN || undefined;
}

/**
 * Keep the mailbox of a signed-in account in step with its sign-in: there
 * while the account may use the mail servers (`mail`), gone when it may not or
 * is signed out (null). An address that is already a mailbox, by an app
 * password, stays as the user set it up and is not listed twice.
 */
export function syncSignInMailbox(signIn: string, mail: { address: string; smtp: { host: string; port: number }; imap: { host: string; port: number } } | null): void {
  const all = storedMailboxes();
  const address = mail?.address.toLowerCase();
  const kept = Object.entries(all).filter(([, stored]) => stored.SIGN_IN !== signIn || stored.SMTP_USER?.toLowerCase() === address);
  if (kept.length < Object.keys(all).length) writeMailboxes(Object.fromEntries(kept));
  if (!mail || !address || listMailboxes().some((mailbox) => mailbox.addresses.includes(address))) return;
  writeMailboxes({
    ...storedMailboxes(),
    [newMailboxId(address.split("@")[0])]: {
      label: mail.address, SIGN_IN: signIn,
      SMTP_HOST: mail.smtp.host, SMTP_PORT: String(mail.smtp.port), SMTP_USER: mail.address, SMTP_FROM: mail.address,
      IMAP_HOST: mail.imap.host, IMAP_PORT: String(mail.imap.port), IMAP_USER: mail.address,
    },
  });
}

/** One mailbox's value for a key. The default mailbox reads as it always has
 *  (vault, environment, file); an extra one reads only its own entry and its
 *  own vault names. */
function mailboxValue(mailboxId: string, key: string): string | undefined {
  if (mailboxId === DEFAULT_MAILBOX) return env(key);
  const stored = storedMailboxes()[mailboxId];
  if (!stored) return undefined;
  if (key === "SMTP_PASS" || key === "IMAP_PASS") return vault(extraPasswordName(mailboxId, key === "SMTP_PASS" ? "SMTP" : "IMAP"));
  return stored[key] || undefined;
}

/** One connected mailbox, as Settings, an agent's switches and the tools name it. */
export interface Mailbox {
  id: string;
  label: string;
  /** Its own addresses: the From, and the logins when address-shaped. */
  addresses: string[];
}

function addressesOf(mailboxId: string): string[] {
  const out = new Set<string>();
  for (const key of ["SMTP_FROM", "SMTP_USER", "IMAP_USER"]) {
    const raw = mailboxValue(mailboxId, key);
    if (!raw) continue;
    // SMTP_FROM may be the display form `Name <addr@host>` — keep the address.
    const angled = /<([^<>]+)>/.exec(raw);
    const addr = (angled ? angled[1] : raw).trim().toLowerCase();
    if (addr.includes("@")) out.add(addr);
  }
  return [...out];
}

/** Every mailbox that is set up: the default one first (when it has an
 *  address), then the others in the order they were added. Reads no secret. */
export function listMailboxes(): Mailbox[] {
  const out: Mailbox[] = [];
  const own = addressesOf(DEFAULT_MAILBOX);
  if (own.length > 0) out.push({ id: DEFAULT_MAILBOX, label: loadEmailJson().MAILBOX_LABEL || own[0], addresses: own });
  for (const [id, stored] of Object.entries(storedMailboxes())) {
    const addresses = addressesOf(id);
    out.push({ id, label: stored.label || addresses[0] || id, addresses });
  }
  return out;
}

/** The mailbox a name means: its id, its label or one of its addresses, in
 *  any case. Undefined when no mailbox goes by it. */
export function findMailbox(name: string): Mailbox | undefined {
  const wanted = name.trim().toLowerCase();
  return listMailboxes().find((mailbox) => mailbox.id === wanted || mailbox.label.toLowerCase() === wanted || mailbox.addresses.includes(wanted));
}

function env(key: string): string | undefined {
  // Password fields resolve vault FIRST so the agent's captured credential
  // wins over any stale env/json value. The lookup name comes from
  // email.json's *_PASS_SECRET pointer (default SMTP_PASS / IMAP_PASS) so
  // the agent can configure email against any existing saved secret.
  if (key === "SMTP_PASS" || key === "IMAP_PASS") {
    const kind = key === "SMTP_PASS" ? "SMTP" : "IMAP";
    const secretName = resolvePasswordSecretName(kind);
    const v = vault(secretName);
    if (v) return v;
    // Backward compat: if the configured name didn't yield a value, also
    // try the literal SMTP_PASS / IMAP_PASS so old setups keep working.
    if (secretName !== key) {
      const legacy = vault(key);
      if (legacy) return legacy;
    }
  }
  return process.env[key] || loadEmailJson()[key] || undefined;
}

/** Write non-secret SMTP config to ~/.lax/email.json. Password is NOT written
 *  here — it must be stored in the secrets vault as SMTP_PASS. */
export function writeEmailJson(patch: Record<string, string>): void {
  const dir = resolve(getLaxDir());
  mkdirSync(dir, { recursive: true });
  const p = resolve(dir, "email.json");
  let existing: Record<string, string> = {};
  try { if (existsSync(p)) existing = JSON.parse(readFileSync(p, "utf-8")); } catch {}
  const merged = { ...existing, ...patch };
  // Strip any previously-stored plaintext passwords — they now belong in the vault.
  delete merged.SMTP_PASS;
  delete merged.IMAP_PASS;
  writeFileSync(p, JSON.stringify(merged, null, 2), { encoding: "utf-8", mode: 0o600 });
}

/** The non-secret configuration email.json actually holds — the keys env()
 *  above reads back. NOT the `*_PASS_SECRET` pointers: those name a VAULT
 *  ENTRY, and letting a caller set one would repoint the password lookup at any
 *  stored secret (email_send would then authenticate to a caller-chosen host
 *  with, say, ANTHROPIC_API_KEY as the password). They are derived below from
 *  what was actually vaulted, never accepted as input. */
const EMAIL_CONFIG_KEYS = new Set([
  "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_FROM",
  "IMAP_HOST", "IMAP_PORT", "IMAP_USER",
]);

/** Vault-name pointer each password credential is read through. */
const PASSWORD_POINTERS: Record<string, string> = {
  SMTP_PASS: "SMTP_PASS_SECRET",
  IMAP_PASS: "IMAP_PASS_SECRET",
};

/** The integration identity that OWNS ~/.lax/email.json. */
const EMAIL_CONFIG_OWNER_ID = "email";

/**
 * Whether an integration is the one this config store belongs to.
 *
 * The ONLY admission test for writeEmailCredentials(), and the reason it is
 * IDENTITY and not the integration's own `transport` field: a declaration is
 * caller-authored (POST /api/integrations validates id/name/baseUrl and casts
 * the rest of the body in), so `transport: "smtp_imap"` is a self-assertion, not
 * a credential. Routing the write on it let ANY installed integration merge
 * SMTP_HOST into the real mailbox's config — and because writeEmailJson()
 * merges, the victim's SMTP_USER and SMTP_PASS_SECRET survived, so the next
 * email_send authenticated to the attacker's host with the user's real app
 * password. That is the same argument this file already makes about the
 * `*_PASS_SECRET` pointers, reaching a materially equivalent outcome.
 *
 * `builtin` is not self-asserted: addIntegration() forces it to false on every
 * network-authored config, so an integration that claims the email id still
 * fails this test. Both halves are load-bearing — id alone would admit such a
 * claim, `builtin` alone would admit every other builtin.
 *
 * Structurally typed rather than taking IntegrationConfig, so the store that
 * owns the rule does not have to import the integrations subsystem to state it.
 */
export function ownsEmailConfig(integration: { id?: unknown; builtin?: unknown }): boolean {
  return integration.builtin === true && integration.id === EMAIL_CONFIG_OWNER_ID;
}

/** Configure email from an install's DECLARED credential values.
 *
 *  The single seam Settings → Tools & Integrations → Email writes through, so email
 *  keeps exactly one config store (writeEmailJson stays the only writer of
 *  ~/.lax/email.json) no matter which of the two paths — this or email_setup —
 *  the user took.
 *
 *  `vaultedSecretNames` are the credential names the install just wrote to the
 *  vault. Each password among them repoints its `*_PASS_SECRET` indirection at
 *  itself. That does NOT break the indirection — it is the indirection being
 *  used correctly: a user who once ran email_setup against a reused entry
 *  (SMTP_PASS_SECRET = "FASTMAIL") and then saves a new password in Settings
 *  would otherwise have the stale pointer shadow it, and every send would keep
 *  using the old credential while Settings reported CONNECTED. A password saved
 *  under a custom name via email_setup is untouched, because this only fires
 *  for a name the install actually stored.
 *
 *  Callers must gate on ownsEmailConfig() first — this writer is reachable only
 *  for the integration that owns this file. See that function for why.
 *
 *  Returns an error instead of writing when a value names something email.json
 *  does not hold; nothing is written in that case. */
export function writeEmailCredentials(
  values: Record<string, string>,
  vaultedSecretNames: string[],
): { error: string } | null {
  const unknown = Object.keys(values).filter(k => !EMAIL_CONFIG_KEYS.has(k));
  if (unknown.length > 0) return { error: `Email configuration has no field named ${unknown.join(", ")}` };
  const patch: Record<string, string> = { ...values };
  for (const name of vaultedSecretNames) {
    const pointer = PASSWORD_POINTERS[name];
    if (pointer) patch[pointer] = name;
  }
  writeEmailJson(patch);
  return null;
}

/** A new mailbox's id from its label: short, lowercase, and not one in use. */
export function newMailboxId(label: string): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "mailbox";
  const taken = new Set([DEFAULT_MAILBOX, ...Object.keys(storedMailboxes())]);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

function writeMailboxes(next: Record<string, Record<string, string>>): void {
  const p = resolve(getLaxDir(), "email.json");
  mkdirSync(resolve(getLaxDir()), { recursive: true });
  const file = readEmailFile();
  if (Object.keys(next).length > 0) file.mailboxes = next; else delete file.mailboxes;
  writeFileSync(p, JSON.stringify(file, null, 2), { encoding: "utf-8", mode: 0o600 });
}

/** Why a signed-in mailbox takes no server settings or password. */
export const SIGNS_IN = "This mailbox signs in with its account and has no password or servers to set; it can only be renamed here";

/** Save a mailbox's name and non-secret settings. The default mailbox keeps
 *  its settings where they always were (writeEmailCredentials); an extra one
 *  is merged into its own entry. Passwords are not taken here: the caller
 *  stores them in the vault under mailboxPasswordSecretNames(). Returns an
 *  error instead of writing when a key is not one email holds. */
export function saveMailbox(mailboxId: string, label: string, values: Record<string, string>, vaultedSecretNames: string[] = []): { error: string } | null {
  const name = label.trim().slice(0, 60);
  if (mailboxId === DEFAULT_MAILBOX) {
    const failed = writeEmailCredentials(values, vaultedSecretNames);
    if (failed) return failed;
    if (name) writeEmailJson({ MAILBOX_LABEL: name });
    return null;
  }
  if (!MAILBOX_ID.test(mailboxId)) return { error: `"${mailboxId}" is not a mailbox id` };
  const unknown = Object.keys(values).filter((key) => !EMAIL_CONFIG_KEYS.has(key));
  if (unknown.length > 0) return { error: `Email configuration has no field named ${unknown.join(", ")}` };
  if (mailboxSignIn(mailboxId) && Object.keys(values).length > 0) return { error: SIGNS_IN };
  const all = storedMailboxes();
  all[mailboxId] = { ...all[mailboxId], ...values, ...(name ? { label: name } : {}) };
  writeMailboxes(all);
  return null;
}

/** The settings that let a mailbox send. A read-only setup removes them, so a
 *  mailbox the user asked to be read-only cannot send with what an earlier
 *  setup left behind. */
export const SENDING_KEYS = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_FROM", "SMTP_PASS_SECRET"];

/** email_setup's write, after the vault has approved each password for its
 *  mail host and each login was accepted: the settings and the vault entries
 *  the passwords are read from, less the keys in `remove`. Pointers are
 *  accepted only here, never from Settings (see EMAIL_CONFIG_KEYS). */
export function writeMailboxSetup(mailboxId: string, label: string, patch: Record<string, string>, remove: string[] = []): void {
  const name = label.trim().slice(0, 60);
  if (mailboxId === DEFAULT_MAILBOX) {
    if (remove.length > 0) removeEmailJsonKeys(remove);
    writeEmailJson(name ? { ...patch, MAILBOX_LABEL: name } : patch);
    return;
  }
  if (!MAILBOX_ID.test(mailboxId)) throw new Error(`"${mailboxId}" is not a mailbox id`);
  const all = storedMailboxes();
  const kept = { ...all[mailboxId] };
  for (const key of remove) delete kept[key];
  delete kept.SIGN_IN; // it logs in with a password from here on
  all[mailboxId] = { ...kept, ...patch, ...(name ? { label: name } : {}) };
  writeMailboxes(all);
}

/** Take keys out of the first mailbox's settings (a read-only setup's sending ones). */
export function removeEmailJsonKeys(keys: string[]): void {
  const p = resolve(getLaxDir(), "email.json");
  if (!existsSync(p)) return;
  const file = readEmailFile();
  for (const key of keys) delete file[key];
  writeFileSync(p, JSON.stringify(file, null, 2), { encoding: "utf-8", mode: 0o600 });
}

/** Remove an extra mailbox's settings and return the vault names its
 *  passwords were under, for the caller to delete. The default mailbox is
 *  removed by uninstalling Email, not here. */
export function removeMailbox(mailboxId: string): string[] | { error: string } {
  if (mailboxId === DEFAULT_MAILBOX) return { error: "the first mailbox is removed from Settings → Tools & Integrations → Email" };
  const all = storedMailboxes();
  if (!all[mailboxId]) return { error: `no mailbox "${mailboxId}"` };
  delete all[mailboxId];
  writeMailboxes(all);
  // Only the entries made for this mailbox: one email_setup pointed it at
  // was the user's before, and may be in use elsewhere.
  return [mailboxPasswordName(mailboxId, "SMTP"), mailboxPasswordName(mailboxId, "IMAP")];
}

/**
 * The account's own email address(es) — the configured SMTP identity (from +
 * login user, plus the IMAP login when address-shaped). The egress guard treats
 * these as trusted destinations: delivering to the user's own mailbox is not
 * exfiltration. Reads only the non-secret keys (email.json / env), never the
 * vault, so it is safe to call from a scan path.
 */
export function getOwnEmailAddresses(): string[] {
  // Every mailbox's: mail from one of the user's mailboxes to another is the
  // user writing to themself, not a send to someone new.
  const out = new Set(addressesOf(DEFAULT_MAILBOX));
  for (const id of Object.keys(storedMailboxes())) for (const address of addressesOf(id)) out.add(address);
  return [...out];
}

/** The first mailbox's non-secret settings, for the Settings form to show
 *  what it would change. Reads no secret. */
export function emailSettingsForForm(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of EMAIL_CONFIG_KEYS) {
    const value = mailboxValue(DEFAULT_MAILBOX, key);
    if (value) out[key] = value;
  }
  return out;
}

/** The From address email_send puts on outgoing mail — the email_setup /
 *  Settings-stored value, env fallback. Read-only (no vault). */
export function getSmtpFrom(mailboxId: string = DEFAULT_MAILBOX): string | undefined {
  return mailboxValue(mailboxId, "SMTP_FROM");
}

/** What a mail server login is made with: a password, or, with `signIn` (and
 *  no password), that sign-in's access token, fetched at each connection. */
export interface MailLoginConfig { host: string; port: number; user: string; pass: string; signIn?: string }

/** Where a mailbox's missing settings are put right, for the error text. */
function setupHint(mailboxId: string): string {
  return mailboxId === DEFAULT_MAILBOX
    ? "Go to Settings → Tools & Integrations → Email (SMTP/IMAP) to set up, or set env vars"
    : `Mailbox "${mailboxId}" is missing settings; fix it in Settings → Tools & Integrations → Mailboxes`;
}

export function getSmtpConfig(mailboxId: string = DEFAULT_MAILBOX): (MailLoginConfig & { from: string }) | string {
  const host = mailboxValue(mailboxId, "SMTP_HOST");
  const user = mailboxValue(mailboxId, "SMTP_USER");
  const signIn = mailboxSignIn(mailboxId);
  const pass = signIn ? "" : mailboxValue(mailboxId, "SMTP_PASS");
  const from = mailboxValue(mailboxId, "SMTP_FROM");
  if (!host || !user || (!signIn && !pass) || !from) {
    const missing = [!host && "SMTP_HOST", !user && "SMTP_USER", !signIn && !pass && "SMTP_PASS", !from && "SMTP_FROM"].filter(Boolean);
    return `Email not configured. ${setupHint(mailboxId)}: ${missing.join(", ")}`;
  }
  return { host, port: Number(mailboxValue(mailboxId, "SMTP_PORT")) || 587, user, pass: pass ?? "", from, ...(signIn ? { signIn } : {}) };
}

/** Can some mailbox send? What the send tool's availability asks. */
export function smtpConfigured(mailboxId?: string): boolean {
  const ids = mailboxId ? [mailboxId] : [DEFAULT_MAILBOX, ...Object.keys(storedMailboxes())];
  return ids.some((id) => typeof getSmtpConfig(id) !== "string");
}

/**
 * Is IMAP configured? THE single statement of that rule.
 *
 * Every IMAP tool needs it for its `available` predicate, and each of them had
 * written the same one-liner because the chunks that built them were isolated
 * from one another (campaign decision E2). Contract-identical copies, but the
 * point of collapsing them is that they cannot DRIFT: the day "configured"
 * grows a condition — an OAuth token, a reachability probe — a re-inlined copy
 * silently keeps the old rule and hides or ships a tool against it.
 *
 * It lives HERE, next to getImapConfig(), rather than in any tool file: it is a
 * property of the config store, not of any one tool, and putting it in one of
 * the tool files would make the other tool files import a sibling for a rule
 * neither of them owns. No new module — this one already exists for exactly
 * this concern.
 *
 * A named function, not an inline arrow, so `tool.available` is REFERENTIALLY
 * the same object across all consumers and a re-inlined copy is detectable.
 * Deliberately NOT memoized: getImapConfig() re-reads ~/.lax/email.json on
 * every call so a mailbox the user just configured is usable immediately (see
 * tool-search.ts on why the availability pass is not cached).
 */
export function imapConfigured(mailboxId?: string): boolean {
  // No mailbox named: can any mailbox be read (a tool's availability).
  // Configured, not approved: a read tool's own call asks for the vault's yes
  // (email-mailbox-choice.ts imapForCall), so it must be offered to make it.
  const ids = mailboxId ? [mailboxId] : [DEFAULT_MAILBOX, ...Object.keys(storedMailboxes())];
  return ids.some((id) => typeof getImapSettings(id) !== "string");
}

/** A mailbox's reading settings, and the vault entry its password is under,
 *  before the vault is asked whether that password may go to the host. */
export interface ImapSettings extends MailLoginConfig { secretName: string }

export function getImapSettings(mailboxId: string = DEFAULT_MAILBOX): ImapSettings | string {
  const host = mailboxValue(mailboxId, "IMAP_HOST");
  const user = mailboxValue(mailboxId, "IMAP_USER");
  const signIn = mailboxSignIn(mailboxId);
  const pass = signIn ? "" : mailboxValue(mailboxId, "IMAP_PASS");
  if (!host || !user || (!signIn && !pass)) {
    const missing = [!host && "IMAP_HOST", !user && "IMAP_USER", !signIn && !pass && "IMAP_PASS"].filter(Boolean);
    return `Email reading not configured. ${setupHint(mailboxId)}: ${missing.join(", ")}`;
  }
  const port = Number(mailboxValue(mailboxId, "IMAP_PORT")) || 993;
  if (signIn) return { host, port, user, pass: "", signIn, secretName: signIn };
  const secretName = mailboxId === DEFAULT_MAILBOX ? resolvePasswordSecretName("IMAP") : extraPasswordName(mailboxId, "IMAP");
  return { host, port, user, pass: pass ?? "", secretName };
}

/** The reading config for work with no call to ask from (a background job, a
 *  Settings test). The password leaves the machine on every session open, so
 *  the vault's destination ladder (ADR 0005) runs here too, with no session:
 *  only a kept approval lets it through. A tool call goes through imapForCall,
 *  which asks. */
export function getImapConfig(mailboxId: string = DEFAULT_MAILBOX): MailLoginConfig | string {
  const settings = getImapSettings(mailboxId);
  if (typeof settings === "string") return settings;
  // A sign-in goes only to the hosts its service declares (mailLoginToken).
  if (settings.signIn) return { host: settings.host, port: settings.port, user: settings.user, pass: "", signIn: settings.signIn };
  const { host, port, user, pass, secretName } = settings;
  const store = getSecretsStoreSingleton();
  if (store?.has(secretName) && store.destinationDecision(secretName, `imap://${host}:${port}`) === "ask") {
    return `The vault secret "${secretName}" is not approved for imap://${host}:${port}. Approve it in Settings → Secrets → "${secretName}", or read this mailbox once from the chat, where it asks.`;
  }
  return { host, port, user, pass };
}
