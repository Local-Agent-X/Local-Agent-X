// What a mail server's "wrong username or password" answer means, said for the
// provider it came from. The server's own text ("Username and Password not
// accepted") tells the user nothing they can act on; for Gmail it is almost
// always one of three things, and each can be checked in a minute.
//
// One owner, so email_setup, Settings' Test, a send and an IMAP connection all
// say the same thing about the same refusal.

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
export function mailLoginHelp(host: string, error: unknown): string {
  if (isEncryptionMissing(error)) {
    return ` ${host} did not offer an encrypted connection (STARTTLS) on this port, so the password was not sent. ` +
      "Use the provider's TLS port (465 for sending, 993 for reading). If this server normally offers encryption here, something on this network may be removing it: try another network.";
  }
  if (!isLoginRefused(error)) return "";
  if (GMAIL_HOST.test(host.trim())) {
    return " Gmail refused the login. Check these three things: " +
      "(1) the password is a 16-letter app password, not your regular Google password; " +
      "(2) the app password was made while signed in to this same Google account; " +
      "(3) 2-Step Verification is on for the account, since app passwords are not offered without it. " +
      "Make a new app password at https://myaccount.google.com/apppasswords, then replace the saved one in Settings → Secrets → Update Value.";
  }
  return ` ${host} refused the username or password. Many providers (Outlook, Yahoo, iCloud) need an app password made in the account's security settings rather than the account's regular password. Replace a wrong saved password in Settings → Secrets → Update Value.`;
}

/** The server's own words for the refusal: imapflow puts them in
 *  `responseText` and leaves "Command failed" as the message. */
function serverText(error: unknown): string {
  const e = error as { message?: unknown; responseText?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message : String(error);
  const said = typeof e?.responseText === "string" ? e.responseText.trim() : "";
  return said && !message.includes(said) ? `${message}: ${said}` : message;
}

/** The error's text with what to check after it, for a tool result or Settings. */
export function describeMailLoginError(host: string, error: unknown): string {
  return serverText(error) + mailLoginHelp(host, error);
}
