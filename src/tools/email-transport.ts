/**
 * How this app connects to a mail server: the one place that decides whether a
 * connection is encrypted. A mail password never crosses the network in the
 * clear. On SMTP's 465 TLS starts with the first byte; on any other port the
 * connection opens in the clear and must be upgraded (STARTTLS) before the
 * login. Without `requireTLS` the upgrade is only taken when the server offers
 * it, so a server that doesn't, or anyone on the way who strips the offer, got
 * the password as plain text.
 *
 * A server on this machine (a local mail bridge) may do without: nothing
 * leaves the machine.
 */
import type { Transporter } from "nodemailer";
import type { ImapFlowOptions } from "imapflow";
import { canonicalizeHost, isLoopbackAddress, isLoopbackHost } from "../security/layer/ip-classification.js";
import type { MailLoginConfig as MailServerLogin } from "./email-config.js";

const SMTPS_PORT = 465;
/** IMAP in the clear until STARTTLS; every other IMAP port is TLS from the first byte. */
const IMAP_STARTTLS_PORT = 143;

function onThisMachine(host: string): boolean {
  const canonical = canonicalizeHost(host.trim());
  return isLoopbackHost(canonical) || isLoopbackAddress(canonical);
}

/** The access token a mailbox that signs in logs in with, current at this
 *  connection; undefined for one with a password. */
export async function loginToken(login: MailServerLogin): Promise<string | undefined> {
  if (!login.signIn) return undefined;
  const [{ mailLoginToken }, { getSecretsStoreSingleton }] = await Promise.all([import("../integrations/app-tokens.js"), import("../secrets.js")]);
  const vault = getSecretsStoreSingleton();
  if (!vault) throw new Error("The vault is not open, so this mailbox cannot sign in.");
  return mailLoginToken(login.signIn, login.host, vault);
}

export function smtpOptions(login: MailServerLogin) {
  const secure = login.port === SMTPS_PORT;
  return {
    host: login.host, port: login.port, secure,
    ...(secure || onThisMachine(login.host) ? {} : { requireTLS: true }),
    auth: { user: login.user, pass: login.pass },
  };
}

/** A connection to send through or to `verify()`. `timeoutMs` bounds each wait
 *  for a caller with someone watching. */
export async function openSmtp(login: MailServerLogin, timeoutMs?: number): Promise<Transporter> {
  const { createTransport } = await import("nodemailer"); // loaded on first use, not at server start
  const accessToken = await loginToken(login);
  return createTransport({
    ...smtpOptions(login),
    ...(accessToken ? { auth: { type: "OAuth2" as const, user: login.user, accessToken } } : {}),
    ...(timeoutMs ? { connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs } : {}),
  });
}

export function imapOptions(login: MailServerLogin): Pick<ImapFlowOptions, "host" | "port" | "secure" | "doSTARTTLS" | "auth"> {
  const secure = login.port !== IMAP_STARTTLS_PORT;
  return {
    host: login.host, port: login.port, secure,
    ...(secure || onThisMachine(login.host) ? {} : { doSTARTTLS: true }),
    auth: { user: login.user, pass: login.pass },
  };
}
