// What a mail server's "wrong username or password" answer means, said for the
// provider it came from. The server's own text ("Username and Password not
// accepted") tells the user nothing they can act on; for Gmail it is almost
// always one of three things, and each can be checked in a minute.
//
// One owner, so email_setup, Settings' Test, a send and an IMAP connection all
// say the same thing about the same refusal.

import { isIP } from "node:net";

/** The server's answer to a refused login, across SMTP (535) and IMAP
 *  (AUTHENTICATIONFAILED), as Gmail, Outlook, Yahoo and iCloud word it. */
const LOGIN_REFUSED = /username and password not accepted|authenticationfailed|authentication (?:failed|unsuccessful)|invalid (?:login|credentials)|\b535[ -]|login failed|badcredentials/i;

const GMAIL_HOST = /(^|\.)(gmail|googlemail)\.com$/i;

/** True when the error is the server refusing the login itself, not a
 *  network, TLS or address problem. */
export function isLoginRefused(error: unknown): boolean {
  const e = error as { message?: unknown; responseText?: unknown; response?: unknown; authenticationFailed?: unknown } | null;
  if (e?.authenticationFailed === true) return true;
  const text = [e?.message, e?.responseText, e?.response].filter((part) => typeof part === "string").join(" ");
  return LOGIN_REFUSED.test(text);
}

/** nodemailer's and imapflow's words for a connection that had to be upgraded
 *  to TLS (email-transport.ts) and could not be. */
const NO_ENCRYPTION = /upgrading connection with STARTTLS|does not support (?:required )?STARTTLS/i;

/** True when the server would only take the login unencrypted. */
export function isEncryptionMissing(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && NO_ENCRYPTION.test(message);
}

/** What to check when `host` refused the login, or offered no encryption to
 *  make it over, as text to put after the error; "" for any other error. */
export function mailLoginHelp(host: string, error: unknown, signedIn = false): string {
  if (isEncryptionMissing(error)) {
    return ` ${host} did not offer an encrypted connection (STARTTLS) on this port, so the password was not sent. ` +
      "Use the provider's TLS port (465 for sending, 993 for reading). If this server normally offers encryption here, something on this network may be removing it: try another network.";
  }
  if (!isLoginRefused(error)) return "";
  if (signedIn) {
    return ` ${host} refused the account's sign-in. Sign in to that account again in Settings → Tools & Integrations and leave its mail access ticked; for a work account, an admin may have IMAP turned off.`;
  }
  if (GMAIL_HOST.test(host.trim())) {
    return " Gmail refused the login. Check these three things: " +
      "(1) the password is a 16-letter app password, not your regular Google password; " +
      "(2) the app password was made while signed in to this same Google account; " +
      "(3) 2-Step Verification is on for the account, since app passwords are not offered without it. " +
      "Make a new app password at https://myaccount.google.com/apppasswords, then replace the saved one in Settings → Secrets → Update Value.";
  }
  return ` ${host} refused the username or password. Many providers (Outlook, Yahoo, iCloud) need an app password made in the account's security settings rather than the account's regular password. Replace a wrong saved password in Settings → Secrets → Update Value.`;
}

/** What the server answered, where imapflow keeps it. */
function serverAnswer(error: unknown): string {
  const said = (error as { responseText?: unknown } | null)?.responseText;
  return typeof said === "string" ? said.trim() : "";
}

/** The server's own words for the refusal: imapflow puts them in
 *  `responseText` and leaves "Command failed" as the message. */
function serverText(error: unknown): string {
  const e = error as { message?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message : String(error);
  const said = serverAnswer(error);
  return said && !message.includes(said) ? `${message}: ${said}` : message;
}

/** The error's text with what to check after it, for a tool result or Settings. */
export function describeMailLoginError(host: string, error: unknown, signedIn = false): string {
  return serverText(error) + mailLoginHelp(host, error, signedIn);
}

/** Whether `error` is Node's for a certificate made out to another name, with
 *  names from the certificate in its message. Read off the certificate on the
 *  error, by what Node lists (tls.checkServerIdentity): for a host asked for
 *  by address, the certificate's addresses; by name, its DNS names, or its
 *  common name. With none of those Node says so in its own words. An error
 *  without its certificate cannot be told apart, and counts as quoting it. */
export function quotesCertificateNames(error: unknown): boolean {
  const e = error as { code?: unknown; host?: unknown; cert?: { subjectaltname?: string; subject?: { CN?: unknown } } } | null | undefined;
  if (e?.code !== "ERR_TLS_CERT_ALTNAME_INVALID") return false;
  if (!e.cert) return true;
  const listed = e.cert.subjectaltname ?? "";
  if (isIP(String(e.host)) !== 0) return listed.includes("IP Address:");
  return listed.includes("DNS:") || Boolean(e.cert.subject?.CN);
}

/** The errors whose message holds the mail server's words, noted where the
 *  words get in (explainConnectFailure). Every other message is imapflow's,
 *  Node's or this app's: a command the server refuses after the login is
 *  "Command failed", its answer left in `responseText`. */
const quotesServer = new WeakSet<object>();

/** Rewords the error a connection failed with: a refused login, or a server
 *  with no encryption, says what to check, whoever reads it. */
export function explainConnectFailure(host: string, error: unknown, signedIn = false): void {
  if (!(error instanceof Error)) return;
  if (quotesCertificateNames(error)) quotesServer.add(error);
  if (!isLoginRefused(error) && !isEncryptionMissing(error)) return;
  if (serverAnswer(error)) quotesServer.add(error);
  error.message = describeMailLoginError(host, error, signedIn);
}

/** What a mail tool's failed result carries beside `error`'s message: that
 *  outside text is in it (sensitive-read-taint.ts), when the server's words
 *  are; otherwise nothing. */
export function mailServerWords(error: unknown): { metadata?: { remote_text: true } } {
  return error instanceof Error && quotesServer.has(error) ? { metadata: { remote_text: true } } : {};
}
