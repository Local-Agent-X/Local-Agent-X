// Settings routes for the user's mailboxes beyond the first: list them, add or
// change one, test it, remove it. The first mailbox is still set up on the
// Email card (integrations.ts); here it is listed, and can be renamed.
//
// Which mailboxes exist and where their passwords may go are the signed-in
// user's to decide: a request in an agent's role is refused, the same as a
// bot channel's connect.

import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeErrorMessage, safeParseBody } from "../../server-utils.js";
import {
  DEFAULT_MAILBOX, getImapConfig, getSmtpConfig, listMailboxes, mailboxPasswordName, mailboxSignIn, newMailboxId, removeMailbox, saveMailbox, SIGNS_IN,
} from "../../tools/email-config.js";
import { testSmtpMailbox } from "./integrations.js";

const LIST = "/api/email/mailboxes";
const ONE = /^\/api\/email\/mailboxes\/([a-z0-9][a-z0-9-]{0,23})(\/test)?$/;
const SETTINGS = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_FROM", "IMAP_HOST", "IMAP_PORT", "IMAP_USER"] as const;

interface SaveBody { label?: unknown; values?: unknown; smtpPassword?: unknown; imapPassword?: unknown }

/** The mailboxes as Settings shows them: names, addresses and whether each
 *  can send and read. No password, and no setting that names one. */
function listed() {
  return listMailboxes().map((mailbox) => ({
    ...mailbox,
    first: mailbox.id === DEFAULT_MAILBOX,
    canSend: typeof getSmtpConfig(mailbox.id) !== "string",
    canRead: typeof getImapConfig(mailbox.id) !== "string",
  }));
}

/** The settings sent, as strings, keeping only the ones a mailbox has. */
function settingsOf(raw: unknown): Record<string, string> | { error: string } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "values maps a setting to its value" };
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(SETTINGS as readonly string[]).includes(key)) return { error: `a mailbox has no setting named ${key}` };
    const text = String(value ?? "").trim();
    if (key.endsWith("_PORT") && text && !/^\d{1,5}$/.test(text)) return { error: `${key} must be a port number` };
    if (text) out[key] = text;
  }
  return out;
}

export const handleMailboxRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const one = ONE.exec(url.pathname);
  if (url.pathname !== LIST && !one) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (method === "GET" && !one) { json(200, { mailboxes: listed() }); return true; }
  if (role === "agent") { json(403, { error: "Only the signed-in user can add, change or remove a mailbox." }); return true; }
  const changed = () => ctx.broadcastAll({ type: "settings_changed", settings: { mailboxes: true } });

  try {
    if (one?.[2]) {
      if (method !== "POST") return false;
      json(200, await testSmtpMailbox("smtp_imap", one[1]));
      return true;
    }
    if (one && method === "DELETE") {
      const removed = removeMailbox(one[1]);
      if ("error" in removed) { json(400, removed); return true; }
      for (const name of removed) ctx.secretsStore.delete(name);
      json(200, { ok: true, mailboxes: listed() });
      changed();
      return true;
    }
    if (method !== "POST") return false;
    const body = ((await safeParseBody(req)) ?? {}) as SaveBody;
    const label = typeof body.label === "string" ? body.label.trim() : "";
    const values = settingsOf(body.values);
    if ("error" in values) { json(400, values); return true; }
    const id = one ? one[1] : newMailboxId(label);
    if (!one && !label) { json(400, { error: "A new mailbox needs a name" }); return true; }
    if (id === DEFAULT_MAILBOX && (Object.keys(values).length > 0 || body.smtpPassword || body.imapPassword)) {
      json(400, { error: "The first mailbox's settings are changed on the Email card; here it can only be renamed" });
      return true;
    }
    if (mailboxSignIn(id) && (body.smtpPassword || body.imapPassword)) { json(400, { error: SIGNS_IN }); return true; }
    // The user typed each password next to its host: that is the approval
    // for the password to go there (the vault's destination ladder).
    for (const [kind, password] of [["SMTP", body.smtpPassword], ["IMAP", body.imapPassword]] as const) {
      if (typeof password !== "string" || !password) continue;
      const name = mailboxPasswordName(id, kind);
      ctx.secretsStore.set(name, password, `Email · ${label || id}`);
      const host = values[`${kind}_HOST`];
      if (host) ctx.secretsStore.approveDestination(name, `${kind.toLowerCase()}://${host}:${values[`${kind}_PORT`] || (kind === "SMTP" ? "587" : "993")}`);
    }
    const failed = saveMailbox(id, label, values);
    if (failed) { json(400, failed); return true; }
    json(200, { ok: true, id, mailboxes: listed() });
    changed();
  } catch (e) {
    json(500, { error: safeErrorMessage(e) });
  }
  return true;
};
