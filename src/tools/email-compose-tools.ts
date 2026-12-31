import type { ServerEvent, ToolDefinition, ToolResult } from "../types.js";
import { DEFAULT_MAILBOX, SENDING_KEYS, findMailbox, getSmtpFrom, mailboxPasswordName, newMailboxId, vault, writeMailboxSetup } from "./email-config.js";
import { describeMailLoginError } from "./email-login-help.js";
import { openSmtp } from "./email-transport.js";
import { MAILBOX_PARAMETER, chooseMailbox } from "./email-mailbox-choice.js";

/** The mailbox email_setup writes: the first one when none is named, the one
 *  going by the name, or a new one by that name. */
function mailboxToSetUp(name: unknown): { id: string; label: string; secretName(kind: "SMTP" | "IMAP"): string } {
  const label = typeof name === "string" ? name.trim() : "";
  const id = !label ? DEFAULT_MAILBOX : findMailbox(label)?.id ?? newMailboxId(label);
  return {
    id,
    label,
    secretName: (kind) => id === DEFAULT_MAILBOX ? `${kind}_PASS` : mailboxPasswordName(id, kind),
  };
}
import { getSecretsStoreSingleton } from "../secrets.js";
import { gateSecretDestinations } from "../secret-destination-gate.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";

export const emailDraft: ToolDefinition = {
  name: "email_draft",
  description: "Compose an email draft without sending. Only you see the result: for the user to review it, put the whole draft in your reply (to, subject, full text, and any cc, bcc and attachments the send will have).",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string", description: "Recipient email address" },
      subject: { type: "string", description: "Email subject line" },
      body: { type: "string", description: "Email body text" },
      mailbox: MAILBOX_PARAMETER,
    },
    required: ["to", "subject", "body"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const to = String(args.to);
    const subject = String(args.subject);
    const body = String(args.body);
    // The From the send would use: the draft is checked against the same mailbox.
    const choice = chooseMailbox(sessionIdOf(args), "email_send", args.mailbox);
    if ("error" in choice) return { content: choice.error, isError: true };
    const from = getSmtpFrom(choice.id) || "(not configured — run email_setup)";
    const draft = `From: ${from}\nTo: ${to}\nSubject: ${subject}\n\n${body}`;
    return { content: draft, metadata: { status: "draft", to, subject } };
  },
};

/** One half of the mailbox email_setup was asked to set up: where its login
 *  goes, as who, and the vault entry its password is read from. */
interface MailLogin { kind: "SMTP" | "IMAP"; host: string; port: number; user: string; secretName: string }

/** The halves the call asks for: sending (SMTP) when it names an SMTP host,
 *  reading (IMAP) when it names an IMAP host. Either alone is a mailbox. */
function loginsAsked(args: Record<string, unknown>, target: ReturnType<typeof mailboxToSetUp>): { smtp?: MailLogin & { from: string }; imap?: MailLogin } | string {
  const text = (key: string) => typeof args[key] === "string" ? String(args[key]).trim() : "";
  const smtpHost = text("smtp_host");
  const imapHost = text("imap_host");
  if (!smtpHost && !imapHost) return "Give smtp_host to send mail, imap_host to read it, or both. A read-only mailbox needs only the IMAP values.";
  const out: { smtp?: MailLogin & { from: string }; imap?: MailLogin } = {};
  if (smtpHost) {
    const user = text("smtp_user");
    if (!user) return "smtp_user is required to send mail: usually the full email address.";
    out.smtp = { kind: "SMTP", host: smtpHost, port: Number(args.smtp_port) || 587, user, from: text("smtp_from") || user, secretName: text("smtp_secret_name") || target.secretName("SMTP") };
  }
  if (imapHost) {
    const user = text("imap_user") || text("smtp_user");
    if (!user) return "imap_user is required to read mail: usually the full email address.";
    out.imap = { kind: "IMAP", host: imapHost, port: Number(args.imap_port) || 993, user, secretName: text("imap_secret_name") || target.secretName("IMAP") };
  }
  return out;
}

/** Why a password is missing from the vault, and how to get one there. */
function missingSecret(login: MailLogin): ToolResult {
  return {
    content:
      `Secret '${login.secretName}' is not in the vault. Either pass ${login.kind.toLowerCase()}_secret_name pointing at an existing entry (use list_secrets to see what's saved), or get a new app password (if the user has not chosen that route over the others connection_options lists, ask first):\n` +
      "1. Ask the user to make an app password at their provider (Gmail: https://myaccount.google.com/apppasswords, which needs 2-Step Verification on).\n" +
      `2. Call request_secret({name: '${login.secretName}', ...}) so they paste it into the secure prompt, never the chat (or browser_capture_to_secret when it appears on a page).\n` +
      "3. Then call email_setup again.",
    isError: true,
  };
}

/** Log in to each half once, before anything is saved: a mailbox that is
 *  listed as set up but cannot log in is worse than none. Null when every
 *  login was accepted, else what the server said and what to check. */
async function loginRefusal(logins: MailLogin[], password: (login: MailLogin) => string): Promise<string | null> {
  for (const login of logins) {
    try {
      if (login.kind === "SMTP") {
        await (await openSmtp({ host: login.host, port: login.port, user: login.user, pass: password(login) })).verify();
      } else {
        const { listFolders } = await import("./email-imap.js");
        await listFolders({ host: login.host, port: login.port, user: login.user, pass: password(login) });
      }
    } catch (e) {
      // The IMAP connection already appends what to check; SMTP's does not.
      const said = login.kind === "SMTP" ? describeMailLoginError(login.host, e) : (e as Error).message;
      return `${login.kind} login to ${login.host}:${login.port} as ${login.user} failed: ${said} Nothing was saved.`;
    }
  }
  return null;
}

export const emailSetup: ToolDefinition = {
  name: "email_setup",
  description:
    "Set up a mailbox on this machine with a mail password (for Gmail, Outlook and most others an app password). It is one way to connect mail, not the only one: call connection_options first and let the user choose. SMTP to send, IMAP to read, or both. A read-only mailbox (read and organize mail, never send) gives only the IMAP values. " +
    "Writes non-secret config (host/port/user/from) to ~/.lax/email.json. " +
    "PASSWORDS are NEVER written here — the password must already live in the encrypted secrets vault. " +
    "Pass `smtp_secret_name` / `imap_secret_name` to point at an existing vault entry (e.g. one saved as 'FASTMAIL'); they default to SMTP_PASS / IMAP_PASS. Gmail, Outlook and Fastmail use one app password for both. " +
    "Each login is tried before anything is saved; a refused login saves nothing and says what to check. " +
    "A vault password is bound to the mail hosts it may reach: the first setup against a new smtp://host:port (or imap://host:port) asks the user once in the chat, before any connection, and a yes is kept; this session's own capture or an op_submit_async pre-bless skips the ask. A declined setup connects to nothing and writes nothing. " +
    "Gmail: smtp.gmail.com port 587, imap.gmail.com port 993. Outlook: smtp-mail.outlook.com 587, outlook.office365.com 993. Yahoo: smtp.mail.yahoo.com 465, imap.mail.yahoo.com 993. Fastmail: smtp.fastmail.com 465, imap.fastmail.com 993.",
  parameters: {
    type: "object",
    properties: {
      smtp_host: { type: "string", description: "SMTP server host for sending (e.g. smtp.gmail.com). Leave out for a read-only mailbox." },
      smtp_port: { type: "number", description: "SMTP port. 465 = SSL, 587 = STARTTLS. Default 587." },
      smtp_user: { type: "string", description: "SMTP username — usually your email address." },
      smtp_from: { type: "string", description: "From address on outgoing mail. Defaults to smtp_user." },
      smtp_secret_name: { type: "string", description: "Vault secret name that holds the SMTP password. Default: SMTP_PASS. Use this when the user already has a credential saved under a different name (e.g. FASTMAIL)." },
      imap_host: { type: "string", description: "IMAP server host for reading mail (e.g. imap.gmail.com)." },
      imap_port: { type: "number", description: "IMAP port. Default 993." },
      imap_user: { type: "string", description: "IMAP username. Defaults to smtp_user if omitted." },
      imap_secret_name: { type: "string", description: "Vault secret name for the IMAP password. Default: IMAP_PASS. Often the same entry as smtp_secret_name." },
      mailbox: { type: "string", description: "Optional. Which mailbox this sets up, by name (e.g. 'Travel'). Leave it out for the first mailbox; a name no mailbox has adds a new one by that name. A new mailbox's passwords default to its own vault entries (EMAIL_<NAME>_SMTP_PASS / _IMAP_PASS)." },
    },
    required: [],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const target = mailboxToSetUp(args.mailbox);
    const asked = loginsAsked(args, target);
    if (typeof asked === "string") return { content: asked, isError: true };
    const logins = [asked.smtp, asked.imap].filter((login): login is MailLogin => !!login);
    const unsaved = logins.find((login) => !vault(login.secretName));
    if (unsaved) return missingSecret(unsaved);

    // The password reaches these hosts (the login check now, every send and
    // read later): each pair must be allowed by the vault's ladder first (ADR 0005).
    const store = getSecretsStoreSingleton()!;
    const gate = await gateSecretDestinations(
      logins.map((login) => {
        const destination = `${login.kind.toLowerCase()}://${login.host}:${login.port}`;
        return { name: login.secretName, destination, purpose: `Send the ${login.secretName} password to ${destination} as the mail login for ${login.user}` };
      }),
      { store, sessionId: sessionIdOf(args) ?? "", toolName: "email_setup", call: args },
    );
    if (!gate.allowed) return gate.result;

    const refused = await loginRefusal(logins, (login) => vault(login.secretName) ?? "");
    if (refused) return { content: refused, isError: true };
    // The server accepted the password, so it is that host's own login: keep
    // the pair approved (ADR 0005), or a pass that held only for this session
    // (its own capture, a pre-bless) leaves Settings' Test and background mail
    // jobs refused with "not approved" for a mailbox that works.
    for (const login of logins) store.approveDestination(login.secretName, `${login.kind.toLowerCase()}://${login.host}:${login.port}`);

    const { smtp, imap } = asked;
    const patch: Record<string, string> = {};
    if (smtp) Object.assign(patch, { SMTP_HOST: smtp.host, SMTP_PORT: String(smtp.port), SMTP_USER: smtp.user, SMTP_FROM: smtp.from, SMTP_PASS_SECRET: smtp.secretName });
    if (imap) Object.assign(patch, { IMAP_HOST: imap.host, IMAP_PORT: String(imap.port), IMAP_USER: imap.user, IMAP_PASS_SECRET: imap.secretName });
    try {
      // A read-only setup takes sending away, so nothing an earlier setup left can send.
      writeMailboxSetup(target.id, target.label, patch, smtp ? [] : SENDING_KEYS);
    } catch (e) {
      return { content: `Config write failed: ${(e as Error).message}`, isError: true };
    }

    return {
      content:
        (smtp ? `SMTP set up and logged in: ${smtp.user}@${smtp.host}:${smtp.port} (from: ${smtp.from}, password from vault entry '${smtp.secretName}'). ` : "") +
        (imap ? `IMAP set up and logged in: ${imap.user}@${imap.host}:${imap.port} (password from '${imap.secretName}'). ` : "") +
        (smtp ? "email_send is ready." : "Read-only: this mailbox cannot send mail.") +
        " Non-secret config in ~/.lax/email.json.",
      metadata: { smtpHost: smtp?.host, imapHost: imap?.host, smtpSecretName: smtp?.secretName, imapSecretName: imap?.secretName, readOnly: !smtp, verified: true },
    };
  },
};
