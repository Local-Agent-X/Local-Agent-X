import type { RouteHandler, ServerContext } from "../../server-context.js";
import type { Role } from "../../rbac.js";
import { jsonResponse, safeErrorMessage, safeParseBody } from "../../server-utils.js";
import { IntegrationRegistry, type IntegrationConfig } from "../../integrations/index.js";
import { normalizeTransport, type IntegrationTransport } from "../../integrations/types.js";
import { checkConnection } from "../../integrations/connection-check.js";
import { keptSecretName } from "../../integrations/auth.js";
import { accountsOf, asAccount, type SignInAccount } from "../../integrations/accounts.js";
import { baseUrlOf, siteUrl } from "../../integrations/site.js";
import { forgetAppToken } from "../../integrations/app-tokens.js";
import { laxOAuthClient } from "../../integrations/oauth-clients.js";
import { revokeSignIn } from "../../integrations/oauth-signin.js";
import { getMessagingChannelDefinition, messagingChannelIds } from "../../session/channel-registry.js";
import { DEFAULT_MAILBOX, SENDING_KEYS, emailSettingsForForm, getImapConfig, getSmtpConfig, imapConfigured, ownsEmailConfig, removeEmailJsonKeys, syncSignInMailbox, writeEmailCredentials } from "../../tools/email-config.js";
import { describeMailLoginError } from "../../tools/email-login-help.js";
import { openSmtp } from "../../tools/email-transport.js";
import { isSecretRequirement } from "../../credentials/requirements.js";
import { appHeldSecretRefusal, normalizeSecretName } from "../../secrets.js";
import { apiHostOf, resolveInstallValues, type InstallBody } from "./integration-install.js";

/**
 * What "test this integration" means for a transport HTTP cannot carry.
 *
 * Switched on the transport rather than assuming the only one that exists
 * today. The body below is SMTP-specific â€” it calls getSmtpConfig() and dials
 * the mailbox â€” so a second non-HTTP transport falling through to it would have
 * the Settings button report the email mailbox's health as that transport's.
 * The `never` assignment after the switch makes adding one a COMPILE error
 * instead, which is the only way this stays honest without a second list.
 *
 * Ownership, not the declared transport, decides who may run the SMTP test, for
 * the reason ownsEmailConfig() gives: `transport` is caller-authored, and the
 * mailbox this dials plus the account it names are the owning integration's, not
 * the caller's.
 */
async function testNonHttpTransport(
  config: { id?: unknown; builtin?: unknown },
  transport: Exclude<IntegrationTransport, "http">,
): Promise<{ status: number; body: Record<string, unknown> }> {
  switch (transport) {
    case "smtp_imap":
      if (!ownsEmailConfig(config)) {
        return { status: 400, body: { error: `Integration "${String(config.id)}" declares the "smtp_imap" transport but does not own the email configuration, so there is nothing here to test` } };
      }
      return { status: 200, body: await testSmtpMailbox(transport) };
  }
  const unreachable: never = transport;
  throw new Error(`No connection test is defined for transport "${String(unreachable)}"`);
}

/**
 * The SMTP handshake behind the email transport's "test".
 *
 * The HTTP branch joins an endpoint path onto `baseUrl`; for email that built
 * `"" + "smtp"` and fired a request at a nonsense URL that could only ever
 * fail. This branch never builds a URL and never claims a connection it did not
 * make: a configuration that is incomplete is reported as incomplete WITHOUT a
 * network call, and a complete one is verified for real â€” the same
 * `transport.verify()` handshake `email_setup` runs, over the same
 * getSmtpConfig() the email_* tools send with, so a green answer here means the
 * mailbox actually accepted these credentials.
 *
 * The host dialled comes from ~/.lax/email.json, NOT from the integration
 * declaration, so this adds no reach: it is the identical connection
 * `email_send` already makes with the identical credential.
 */
export async function testSmtpMailbox(
  transport: Exclude<IntegrationTransport, "http">,
  mailboxId: string = DEFAULT_MAILBOX,
): Promise<Record<string, unknown>> {
  const cfg = getSmtpConfig(mailboxId);
  // A read-only mailbox (IMAP set up, no SMTP) is tested by reading its folder list.
  if (typeof cfg === "string" && imapConfigured(mailboxId)) return testImapMailbox(transport, mailboxId);
  if (typeof cfg === "string") return { ok: false, transport, error: cfg };
  try {
    // Matched to the HTTP probe's timeoutMs so neither branch can hang the
    // Settings button longer than the other.
    await (await openSmtp(cfg, 10000)).verify();
    return { ok: true, transport, status: "SMTP", statusText: `authenticated as ${cfg.user} at ${cfg.host}:${cfg.port}` };
  } catch (e) {
    return { ok: false, transport, error: `SMTP ${cfg.host}:${cfg.port} — ${describeMailLoginError(cfg.host, e, !!cfg.signIn)}` };
  }
}

/** The IMAP login behind a read-only mailbox's "test": one folder listing. */
async function testImapMailbox(transport: Exclude<IntegrationTransport, "http">, mailboxId: string = DEFAULT_MAILBOX): Promise<Record<string, unknown>> {
  const cfg = getImapConfig(mailboxId);
  if (typeof cfg === "string") return { ok: false, transport, error: cfg };
  try {
    const { listFolders } = await import("../../tools/email-imap.js");
    const folders = await listFolders(cfg);
    return { ok: true, transport, status: "IMAP", statusText: `read ${folders.length} folders as ${cfg.user} at ${cfg.host}:${cfg.port} (read-only: no outgoing mail is set up)` };
  } catch (e) {
    return { ok: false, transport, error: `IMAP ${cfg.host}:${cfg.port} — ${(e as Error).message}` };
  }
}

/**
 * Where a `secret: false` install value is persisted, chosen by which config
 * store the integration OWNS.
 *
 * `secret: false` means "config, not credential": it must not be encrypted at
 * rest in the vault, so it needs a sink of its own. ~/.lax/email.json is the
 * only such sink, it belongs to the builtin `email` integration, and
 * writeEmailJson() stays its only writer.
 *
 * Routing on the DECLARED transport instead was the defect this replaces:
 * `transport` is a field the caller supplies, so any installed integration could
 * name `smtp_imap` and merge SMTP_HOST into the real mailbox's config â€” see
 * ownsEmailConfig(), which is where that argument lives, so this route and the
 * store cannot drift about who may write it.
 *
 * An integration that owns no config store has nowhere to put such a value, and
 * no builtin declares one. Dropping it is what this route used to do for EVERY
 * non-secret credential, and it is the silent success the rest of this seam
 * removes: it answers 200 and marks the integration CONNECTED over a value it
 * threw away. So it is refused instead â€” the same 400 a non-owner now gets, for
 * the same reason, rather than a 200 over a discarded write.
 */
function persistNonSecretValues(
  config: IntegrationConfig,
  values: Record<string, string>,
  vaultedSecretNames: string[],
  integrations: ServerContext["integrations"],
): { error: string } | null {
  if (Object.keys(values).length === 0) return null;
  if (ownsEmailConfig(config)) return writeEmailCredentials(values, vaultedSecretNames);
  // A built-in at the user's own address keeps that one value with its settings.
  const site = config.builtin ? config.site : undefined;
  if (site && Object.keys(values).every((name) => name === site.name)) {
    const refused = integrations.setSiteValue(config.id, values[site.name].trim());
    return refused ? { error: refused } : null;
  }
  return { error: `Integration "${String(config.id)}" declares non-secret credential(s) ${Object.keys(values).join(", ")} but owns no configuration store to hold them` };
}

/** The integration's secret credentials already in the vault, by name only:
 *  the setup form offers to use them instead of asking for them again. */
function savedCredentialNames(config: IntegrationConfig, secrets: ServerContext["secretsStore"]): string[] {
  return config.credentials.filter((c) => isSecretRequirement(c) && secrets.has(c.name)).map((c) => c.name);
}

/** Why a declaration's credential names cannot be vault names, or null when
 *  they can. The rule is POST /api/secrets' own. That route rewrites a name to
 *  fit; here one that does not fit is refused, since the integration would go
 *  on looking for its key under the name it declared. */
function credentialNameRefusal(declared: { credentials?: unknown; secretName?: unknown }): string | null {
  const listed = Array.isArray(declared.credentials) ? declared.credentials.map((c: { name?: unknown } | null) => c?.name) : [];
  for (const name of [...listed, declared.secretName ?? ""]) {
    if (typeof name !== "string") return "Invalid credential name: it must be text";
    const allowed = normalizeSecretName(name);
    if (name !== allowed) return `Invalid credential name "${name}": use capital letters, digits and _ only, such as ${allowed}`;
    const appHeld = appHeldSecretRefusal(name);
    if (appHeld) return appHeld;
  }
  return null;
}

/** Connect an integration: store the values supplied for it, or use the keys
 *  already saved for it, and mark it installed. */
function installIntegration(ctx: ServerContext, role: Role, body: InstallBody): { status: number; data: unknown } {
  const config = ctx.integrations.get(body.id);
  if (!config) return { status: 404, data: { error: "Integration not found" } };
  const badName = credentialNameRefusal(config);
  if (badName) return { status: 400, data: { error: badName } };
  const resolved = resolveInstallValues(config.credentials, body, (name) => ctx.secretsStore.has(name));
  if ("error" in resolved) return { status: 400, data: { error: resolved.error } };
  // Tying a key already in the vault to a service is the user's call: an
  // agent's request could otherwise connect a service with a key it never saw.
  if (resolved.kept.length > 0 && role === "agent") {
    return { status: 403, data: { error: `Only the user can set up ${config.name} with a key already saved (${resolved.kept.join(", ")})` } };
  }
  // Split by DECLARED kind, then persist each half to the sink that kind
  // belongs in. A `secret: false` requirement is config (SMTP_HOST) and must
  // never reach the encrypted vault; a secret must never reach the plaintext
  // config file. That split is the whole point of the flag.
  const nonSecret: Record<string, string> = {};
  const vaulted: Array<{ name: string; value: string }> = [];
  for (const { requirement, value } of resolved.values) {
    if (isSecretRequirement(requirement)) vaulted.push({ name: requirement.name, value });
    else nonSecret[requirement.name] = value;
  }
  // Config first: it validates before it writes, so a rejected install leaves
  // the vault â€” the sensitive half â€” untouched.
  const readOnly = body.readOnly === true && ownsEmailConfig(config);
  if (readOnly && resolved.values.some(({ requirement }) => requirement.name.startsWith("SMTP_"))) {
    return { status: 400, data: { error: "A read-only mailbox takes no SMTP (sending) values" } };
  }
  const persisted = persistNonSecretValues(config, nonSecret, vaulted.map(v => v.name), ctx.integrations);
  if (persisted) return { status: 400, data: { error: persisted.error } };
  if (readOnly) removeEmailJsonKeys(SENDING_KEYS);
  for (const { name, value } of vaulted) {
    // `config.name` is the human-readable service label the Secrets UI shows;
    // it is metadata, not an ownership record â€” nothing reads it back.
    ctx.secretsStore.set(name, value, config.name);
  }
  // The user connected these keys to the address the form shows: that is the
  // approval for them to go there (the vault's destination ladder). A built-in's
  // address ships with the app and needs none; an agent's request is no approval.
  if (!config.builtin && role === "operator") {
    for (const name of [...vaulted.map((v) => v.name), ...resolved.kept]) ctx.secretsStore.approveDestination(name, config.baseUrl);
  }
  ctx.integrations.markInstalled(body.id, true);
  // Handing over a key for a service is the consent the web-access allowlist
  // records, so its host is allowed here: under strict web access a run with
  // nobody to click "Allow & retry" (a spawned agent, a scheduled job) was
  // otherwise blocked at the first call. Built-ins only: a custom integration's
  // base URL is authored over the network, by the agent as readily as by the
  // user, and must not be a way to widen the agent's own web access.
  // A built-in that trades a client ID for app tokens needs its token server too.
  // The addresses are read after the site value above is saved.
  const installed = ctx.integrations.get(body.id) ?? config;
  const auth = installed.auth;
  const tokenUrl = auth?.type === "client_credentials" ? siteUrl(installed, auth.tokenUrl)
    : auth?.type === "oauth" && auth.withoutSignIn?.type === "client_credentials" ? auth.withoutSignIn.tokenUrl : null;
  const hosts = config.builtin
    ? [apiHostOf(baseUrlOf(installed) ?? ""), tokenUrl ? apiHostOf(tokenUrl) : null].filter((h): h is string => !!h)
    : [];
  if (hosts.length > 0) {
    for (const host of hosts) ctx.security.egress.allow(host);
    ctx.broadcastAll({ type: "settings_changed", settings: { egress: ctx.security.egress.snapshot() } });
  }
  return { status: 200, data: { ok: true, id: body.id, secretName: config.secretName } };
}

const signedInAccounts = (ctx: ServerContext, config: IntegrationConfig): SignInAccount[] => accountsOf(config, (name) => Boolean(ctx.secretsStore.get(name)));

/** Sign one account out: revoked at the service first, then its tokens, what
 *  is recorded of it and its mailbox are forgotten. */
async function signOutAccount(ctx: ServerContext, config: IntegrationConfig, account: SignInAccount): Promise<void> {
  await revokeSignIn(asAccount(config, account), ctx.secretsStore);
  ctx.secretsStore.delete(account.auth.refreshToken);
  ctx.secretsStore.delete(account.auth.accessToken);
  forgetAppToken(account.auth.accessToken);
  ctx.integrations.forgetOAuthGrant(config.id, account.key);
  if (!account.auth.mail) return;
  syncSignInMailbox(account.auth.accessToken, null);
  ctx.broadcastAll({ type: "settings_changed", settings: { mailboxes: true } });
}

/** Test an HTTP integration's credential with the read it declares, through the
 *  SSRF-pinned egress chokepoint (integrations/connection-check.ts). Each
 *  signed-in account is tested; the first that fails is the answer. */
async function testHttpIntegration(ctx: ServerContext, config: IntegrationConfig): Promise<{ status: number; data: unknown }> {
  const accounts = signedInAccounts(ctx, config);
  if (accounts.length > 0) {
    let result = await checkConnection(asAccount(config, accounts[0]), ctx.secretsStore);
    for (const account of accounts.slice(1)) {
      if (!result.ok) break;
      result = await checkConnection(asAccount(config, account), ctx.secretsStore);
    }
    return { status: 200, data: result };
  }
  // Nobody is signed in: the credential is what it sends without a sign-in.
  const signIn = config.builtin && config.auth?.type === "oauth" ? config.auth : null;
  const ready = (!signIn || signIn.withoutSignIn) && Boolean(ctx.secretsStore.get(config.secretName));
  if (!ready) {
    return { status: 400, data: { error: !signIn ? `No credentials found. Save your ${config.secretName} first.`
      : signIn.withoutSignIn ? `Sign in to ${config.name}, or save your ${config.secretName} first.` : `Not signed in to ${config.name} yet.` } };
  }
  return { status: 200, data: await checkConnection(config, ctx.secretsStore) };
}

/** What an integration's id may be. It names the integration in URLs and in the
 *  Settings page, and whoever adds one (the agent included) chooses it. */
const INTEGRATION_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export const handleIntegrationsRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === "/api/integrations") {
    // A sign-in integration says whether LAX's own app for it is set up, so
    // Settings knows to offer the user's own instead, whether the user saved
    // their own, and whether anyone is signed in. Names only, never values.
    json(200, ctx.integrations.list().map((c) => (c.builtin && c.auth?.type === "oauth" ? {
      ...c,
      laxAppReady: laxOAuthClient(c.auth) !== null,
      ownAppSaved: ctx.secretsStore.has(c.auth.clientId),
      signedIn: signedInAccounts(ctx, c).length > 0,
      accounts: signedInAccounts(ctx, c).map(({ key, account, options }) => ({ key, account, options })),
    } : c))); return true;
  }
  if (method === "GET" && url.pathname === "/api/integrations/schema") {
    json(200, { schema: IntegrationRegistry.getIntegrationSchema() }); return true;
  }
  if (method === "GET" && url.pathname.startsWith("/api/integrations/") && !url.pathname.includes("install") && !url.pathname.includes("uninstall") && !url.pathname.includes("toggle") && !url.pathname.includes("test") && !url.pathname.includes("schema")) {
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    const config = ctx.integrations.get(id);
    if (!config) { json(404, { error: "Integration not found" }); return true; }
    // Email's form shows the mailbox it would change: its non-secret settings.
    const currentSettings = ownsEmailConfig(config) ? emailSettingsForForm() : undefined;
    json(200, { ...config, savedCredentials: savedCredentialNames(config, ctx.secretsStore), ...(currentSettings ? { currentSettings } : {}) }); return true;
  }
  if (method === "POST" && url.pathname === "/api/integrations/install") {
    const body = await safeParseBody(req) as InstallBody | null;
    if (!body) { json(400, { error: "Invalid JSON" }); return true; }
    const out = installIntegration(ctx, role, body);
    json(out.status, out.data); return true;
  }
  if (method === "POST" && url.pathname === "/api/integrations/uninstall") {
    const body = await safeParseBody(req) as { id: string; account?: unknown } | null;
    if (!body) { json(400, { error: "Invalid JSON" }); return true; }
    const config = ctx.integrations.get(body.id);
    if (!config) { json(404, { error: "Integration not found" }); return true; }
    // One of several signed-in accounts: the others stay connected.
    if (typeof body.account === "string") {
      const accounts = signedInAccounts(ctx, config);
      const leaving = accounts.find((account) => account.key === body.account);
      if (!leaving) { json(404, { error: "No such account is signed in" }); return true; }
      if (accounts.length > 1) {
        await signOutAccount(ctx, config, leaving);
        json(200, { ok: true, id: body.id });
        return true;
      }
    }
    // The PRIMARY credential only. Deleting the whole declared list was tried
    // and withdrawn: bounding it to "what this install wrote" recorded the
    // owner in the vault entry's free-text `service` label, which is forgeable
    // by any caller of POST /api/secrets and which silently orphaned any secret
    // the user had relabelled in the Secrets UI. Deleting the declared list
    // UNBOUNDED is worse still, because POST /api/integrations accepts any
    // credential list.
    //
    // All 11 builtins declare exactly one credential, so this is complete in
    // production today and identical to the behaviour that shipped before this
    // chunk. C7 is where email first gets a real multi-credential list, and so
    // is where multi-credential cleanup becomes a real problem worth solving.
    // `secretName` is derived from credentials[0] and is "" when an integration
    // declares none â€” there is then nothing to delete.
    // A token a chat channel signs in with (Discord's and Slack's bots share
    // theirs with the integration) stays: deleting it would sign that channel
    // out without a word. The Secrets page still deletes it.
    const channel = messagingChannelIds().map(getMessagingChannelDefinition).find((d) => d.tokenSecret === config.secretName);
    if (config.secretName && !channel) ctx.secretsStore.delete(config.secretName);
    // The app token LAX kept for it is LAX's own, so it goes too.
    const kept = keptSecretName(config);
    // A sign-in is revoked at the service first, then forgotten; the user's
    // own app (its client ID and secret) stays for the next sign-in.
    if (config.builtin && config.auth?.type === "oauth") {
      for (const account of signedInAccounts(ctx, config)) await signOutAccount(ctx, config, account);
      ctx.integrations.forgetOAuthGrant(config.id, "");
    }
    if (kept) { ctx.secretsStore.delete(kept); forgetAppToken(kept); }
    ctx.integrations.markInstalled(body.id, false);
    json(200, { ok: true, id: body.id, ...(channel ? { keptFor: channel.displayName, keptSecret: config.secretName } : {}) }); return true;
  }
  if (method === "POST" && url.pathname === "/api/integrations/toggle") {
    const body = await safeParseBody(req) as { id: string; enabled: boolean };
    ctx.integrations.setEnabled(body.id, body.enabled);
    json(200, { ok: true, id: body.id, enabled: body.enabled }); return true;
  }
  if (method === "POST" && url.pathname === "/api/integrations") {
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    if (!body.id || !body.name || !body.baseUrl) { json(400, { error: "id, name, and baseUrl are required" }); return true; }
    if (typeof body.id !== "string" || !INTEGRATION_ID.test(body.id)) { json(400, { error: "Invalid integration ID: use 1 to 64 letters, digits, - or _" }); return true; }
    const badName = credentialNameRefusal(body);
    if (badName) { json(400, { error: badName }); return true; }
    body.builtin = false; body.installed = false; body.enabled = true;
    if (!body.endpoints) body.endpoints = [];
    if (!body.headers) body.headers = {};
    try {
      ctx.integrations.addIntegration(body as unknown as import("../../integrations/index.js").IntegrationConfig);
    } catch (e) { json(400, { error: safeErrorMessage(e) }); return true; }
    json(200, { ok: true, id: body.id }); return true;
  }
  if (method === "DELETE" && url.pathname.startsWith("/api/integrations/")) {
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    if (!INTEGRATION_ID.test(id)) { json(400, { error: "Invalid integration ID" }); return true; }
    const removed = ctx.integrations.removeIntegration(id);
    if (!removed) { json(400, { error: "Cannot delete built-in integration" }); return true; }
    json(200, { ok: true, deleted: id }); return true;
  }
  if (method === "POST" && url.pathname === "/api/integrations/test") {
    const body = await safeParseBody(req) as { id: string };
    const config = ctx.integrations.get(body.id);
    if (!config) { json(404, { error: "Integration not found" }); return true; }
    // Before the vault lookup, not after: a non-HTTP transport resolves its own
    // credential through its own config path (email's SMTP_PASS_SECRET
    // indirection lets the password live under any vault name), so gating it on
    // `secretsStore.get(secretName)` would refuse to test a working mailbox.
    const transport = normalizeTransport((config as { transport?: unknown }).transport);
    if (transport !== "http") {
      const { status, body: result } = await testNonHttpTransport(config, transport);
      json(status, result); return true;
    }
    const out = await testHttpIntegration(ctx, config);
    json(out.status, out.data);
    return true;
  }

  return false;
};
