/**
 * Which mailbox a mail tool's call uses. The one place that decides it, for
 * every email_* tool: the mailbox the call names (its `mailbox` argument: an
 * id, a label or an address), or, when it names none, the session's own.
 *
 * A personal agent's session may use only the mailboxes switched on for it
 * that let it use this tool (session/agent-binding.ts boundAgentMailboxes):
 * Steve may send from Travel and only read Personal. Its own mailbox is the
 * first of those. Every other session (the main chat, a mission) may use any
 * mailbox, and its own is the first one set up.
 */
import { appHeldSecretRefusal, getSecretsStoreSingleton } from "../secrets.js";
import { gateSecretDestinations } from "../secret-destination-gate.js";
import type { ToolResult } from "../types.js";
import { boundAgentMailboxes, boundAgentSecretRefusal } from "../session/agent-binding.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { findMailbox, getImapConfig, getImapSettings, getSmtpConfig, listMailboxes, mailboxPasswordSecretNames, DEFAULT_MAILBOX, type MailLoginConfig } from "./email-config.js";

/** The schema entry every mail tool takes, so they all describe it alike. */
export const MAILBOX_PARAMETER = {
  type: "string",
  description: "Which of the user's mailboxes to use, by its name or address. Leave it out to use your own (the first one you have).",
} as const;

export type MailboxChoice = { id: string } | { error: string };

function names(ids: readonly string[]): string {
  const all = listMailboxes();
  return ids.map((id) => all.find((mailbox) => mailbox.id === id)?.label ?? id).map((label) => `"${label}"`).join(", ");
}

export function chooseMailbox(sessionId: string | undefined, toolName: string, requested: unknown): MailboxChoice {
  const usable = boundAgentMailboxes(sessionId, toolName);
  const asked = typeof requested === "string" ? requested.trim() : "";
  if (asked) {
    const mailbox = findMailbox(asked);
    if (!mailbox) {
      const known = listMailboxes().map((candidate) => candidate.id);
      return { error: `No mailbox is called "${asked}". ${known.length > 0 ? `The mailboxes are ${names(known)}.` : "No mailbox is set up."}` };
    }
    if (usable && !usable.includes(mailbox.id)) {
      return { error: `This agent may not use ${toolName} on the "${mailbox.label}" mailbox; the user switches mailboxes on in the agent's settings.${usable.length > 0 ? ` It may use ${names(usable)}.` : ""}` };
    }
    return { id: mailbox.id };
  }
  if (usable) {
    return usable.length > 0
      ? { id: usable[0] }
      : { error: `No mailbox is switched on for this agent to use ${toolName}; the user switches mailboxes on in the agent's settings.` };
  }
  // Nothing set up still answers the default: its config error says how to set it up.
  return { id: listMailboxes()[0]?.id ?? DEFAULT_MAILBOX };
}

/** The mailbox this call uses, held to the vault's own rule as well: a
 *  personal agent uses only the passwords of the connectors switched on for
 *  it (session/agent-binding.ts boundAgentSecretRefusal). The mailbox's
 *  connector lists its passwords, so this agrees with the choice above; it is
 *  asked here so the credential never leaves on the choice alone. A password
 *  entry pointed at one of the app's own names (an MCP sign-in) is refused
 *  for every session. */
function mailboxForCall(toolName: string, args: Record<string, unknown>, kind: 0 | 1): MailboxChoice {
  const sessionId = sessionIdOf(args);
  const choice = chooseMailbox(sessionId, toolName, args.mailbox);
  if ("error" in choice) return choice;
  const password = mailboxPasswordSecretNames(choice.id)[kind];
  if (!password) return choice; // it signs in: the mailbox's own switch, checked above, is the whole permission
  const appHeld = appHeldSecretRefusal(password);
  if (appHeld) return { error: `That mailbox's password entry cannot be used: ${appHeld}` };
  const refused = boundAgentSecretRefusal(password, sessionId);
  return refused ? { error: `This agent may not use that mailbox: ${refused}` } : choice;
}

export type ImapConfig = MailLoginConfig;

/** The reading config of the mailbox this call uses, or why there is none: a
 *  string when the mailbox is not set up, the vault gate's own result when its
 *  password may not go to the host. The gate is the one every emitter runs
 *  (ADR 0005) with this call's stamps: a password this chat saved, a kept
 *  approval and Agent in Command let it through, an attended chat gets a card,
 *  unattended work a needs-you item. Reading refused with no way to ask left
 *  the agent sending the owner to a card that never came (2026-12-18). */
export async function imapForCall(toolName: string, args: Record<string, unknown>): Promise<ImapConfig | ToolResult | string> {
  const choice = mailboxForCall(toolName, args, 1);
  if ("error" in choice) return choice.error;
  const settings = getImapSettings(choice.id);
  if (typeof settings === "string") return settings;
  const { secretName, ...config } = settings;
  if (config.signIn) return config; // goes only to its service's own mail hosts (mailLoginToken)
  const store = getSecretsStoreSingleton();
  if (!store?.has(secretName)) return config; // a password from the environment or the file, not the vault
  const destination = `imap://${config.host}:${config.port}`;
  const gate = await gateSecretDestinations(
    [{ name: secretName, destination, purpose: `Send the ${secretName} password to ${destination} as the mail login for ${config.user}` }],
    { store, sessionId: sessionIdOf(args) ?? "", toolName, call: args },
  );
  return gate.allowed ? config : gate.result;
}

/** The reading config for a lookup a call makes on the side (email_send's
 *  reply check), which never raises a card of its own: only a kept approval
 *  lets the password through, else the lookup goes without. */
export function imapForLookup(toolName: string, args: Record<string, unknown>): ReturnType<typeof getImapConfig> {
  const choice = mailboxForCall(toolName, args, 1);
  return "error" in choice ? choice.error : getImapConfig(choice.id);
}

/** The sending config of the mailbox this call uses, or why there is none. */
export function smtpForCall(toolName: string, args: Record<string, unknown>): ReturnType<typeof getSmtpConfig> {
  const choice = mailboxForCall(toolName, args, 0);
  return "error" in choice ? choice.error : getSmtpConfig(choice.id);
}
