/**
 * The sign-ins whose account holds the user's private content (mail, calendar,
 * files), and what one request made with such a sign-in does with text it
 * carries: keeps it in the user's own account, or hands it to people.
 *
 * tool-execution/ asks. What a request made with the account's token returns
 * is private (private-read-record.ts), and one that carries private text is
 * judged by who receives it (private-content-gate.ts), not by the service's
 * host: mail to a stranger leaves through the same address the mail was read
 * from.
 *
 * Which account a request is made with is read from the vault name it sends,
 * the one fact the model cannot word differently. private-accounts.test.ts
 * checks every built-in sign-in is listed here or reviewed as holding none.
 */
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { activeIntegrationRegistry } from "./registry.js";

interface AccountApi {
  /** What the card calls the account. */
  label: string;
  /** The account's API, by address: `host` + path. Anything else the token is
   *  sent to is judged as the site it is (www.googleapis.com also serves
   *  other people's storage). */
  api: RegExp;
  /** The address of one message: who it is from and to already have it. */
  message: RegExp;
  /** Writes that put text in the account where nobody else sees it, when they
   *  name no people. */
  keeps: readonly RegExp[];
  /** Writes that move or mark what is there, and show it to nobody. */
  files: RegExp;
}

export const PRIVATE_ACCOUNTS: Readonly<Record<string, AccountApi>> = {
  "google-workspace": {
    label: "your Google account",
    api: /^(?:www\.googleapis\.com\/(?:upload\/)?(?:gmail\/v1\/users|calendar\/v3|drive\/v3)|gmail\.googleapis\.com\/gmail\/v1\/users)\//,
    message: /\/gmail\/v1\/users\/[^/]+\/messages\/[^/]+$/,
    keeps: [/^POST [^ ]+\/gmail\/v1\/users\/[^/]+\/drafts$/, /^POST [^ ]+\/calendar\/v3\/calendars\/primary\/events$/, /^POST [^ ]+\/drive\/v3\/files$/],
    files: /^POST [^ ]+\/gmail\/v1\/users\/[^/]+\/(?:messages|threads)\/(?:[^/]+\/(?:modify|trash|untrash)|batchModify)$/,
  },
  "microsoft-365": {
    label: "your Microsoft account",
    api: /^graph\.microsoft\.com\/(?:v1\.0|beta)\/me(?:\/|$)/i,
    message: /\/me\/messages\/[^/]+$/i,
    keeps: [/^POST [^ ]+\/me\/messages$/i, /^POST [^ ]+\/me\/events$/i],
    files: /^POST [^ ]+\/me\/messages\/[^/]+\/move$/i,
  },
};

let tokens: Array<{ id: string; name: RegExp }> | undefined;

/** The vault name of each account's access token; a further account's has its
 *  key after it (accounts.ts). Read on first use, not while modules load. */
function accountTokens(): Array<{ id: string; name: RegExp }> {
  return tokens ??= BUILTIN_INTEGRATIONS.flatMap(({ id, auth }) => (id in PRIVATE_ACCOUNTS && auth?.type === "oauth"
    ? [{ id, name: new RegExp(`\\{\\{\\s*${auth.accessToken}(?:_[A-Z0-9_]{1,24})?\\s*\\}\\}`) }] : []));
}

function headersOf(args: Record<string, unknown>): Array<[string, string]> {
  let headers = args.headers;
  if (typeof headers === "string") { try { headers = JSON.parse(headers); } catch { return [["", headers as string]]; } }
  return headers && typeof headers === "object" ? Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]) : [];
}

/** The private account a request is made with, or null. */
export function privateAccountOf(args: Record<string, unknown>): AccountApi | null {
  const sent = [...headersOf(args).map(([, v]) => v), typeof args.body === "string" ? args.body : ""].join("\n");
  const token = accountTokens().find((t) => t.name.test(sent));
  return token ? PRIVATE_ACCOUNTS[token.id] : null;
}

/** The addresses the user is signed in as at these services: their own. */
export function signedInAddresses(): string[] {
  return Object.keys(PRIVATE_ACCOUNTS).flatMap((id) => {
    const config = activeIntegrationRegistry()?.get(id);
    return [config?.oauthAccount, ...(config?.moreAccounts ?? []).map((a) => a.account)];
  }).filter((a): a is string => !!a && a.includes("@")).map((a) => a.toLowerCase());
}

export type AccountDelivery =
  /** Reads, moves or marks what is there: the text reaches nobody. */
  | { to: "nobody" }
  /** Kept in the user's own account, where a later call could share it. */
  | { to: "account" }
  /** Sent to, or shared with, whoever these address fields name. */
  | { to: "people"; fields: string[] }
  /** Changes the account in a way that may show it to others; who is not said. */
  | { to: "unsaid" };

export interface AccountRequest { label: string; delivery: AccountDelivery; origin: string; path: string }

const JSON_ADDRESS = /^(?:email|emailaddress|address)$/i;

/** Every address a JSON body names as a person: an attendee's `email`, a
 *  permission's `emailAddress`, a recipient's `emailAddress.address`. */
function peopleIn(value: unknown, out: string[] = []): string[] {
  if (!value || typeof value !== "object") return out;
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === "string" && JSON_ADDRESS.test(key)) out.push(v);
    else peopleIn(v, out);
  }
  return out;
}

/** The To, Cc and Bcc lines of a mail message. */
function mailRecipients(message: string): string[] {
  const head = message.split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, " ");
  return head.split(/[\r\n]+/).flatMap((line) => /^\s*(?:to|cc|bcc)\s*:(.*)$/i.exec(line)?.[1].trim() || []);
}

/** The whole message a Gmail body carries, decoded; undefined when the body
 *  has none, null when it can't be told which. */
function mailMessage(body: unknown): string | null | undefined {
  const holder = body as { raw?: unknown; message?: { raw?: unknown } } | null;
  const raw = holder?.message?.raw ?? holder?.raw;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || (holder?.message?.raw !== undefined && holder?.raw !== undefined)) return null;
  return Buffer.from(raw, "base64url").toString("utf8");
}

function deliveryOf(account: AccountApi, method: string, address: string, args: Record<string, unknown>): AccountDelivery {
  if (method === "GET" || method === "HEAD" || method === "DELETE") return { to: "nobody" };
  const call = `${method} ${address}`;
  if (account.files.test(call)) return { to: "nobody" };
  const text = typeof args.body === "string" ? args.body : "";
  let body: unknown;
  try { body = JSON.parse(text); } catch { /* an upload, or nothing: judged by its address */ }
  const mail = mailMessage(body);
  const fields = mail === undefined ? peopleIn(body) : mail === null ? [] : mailRecipients(mail);
  if (fields.length > 0) return { to: "people", fields };
  // A file put in a folder is seen by whoever the folder is shared with, and
  // what a body from a file says is not known here.
  const kept = mail !== null && !args.body_file && !/parents|\\u/i.test(body === undefined ? text : JSON.stringify(Object.keys(Object(body))));
  return kept && account.keeps.some((k) => k.test(call)) ? { to: "account" } : { to: "unsaid" };
}

/**
 * What an http_request does with the text it carries, when it is a call to the
 * private account it signs in to; null for any other request, which is judged
 * as the site it goes to. One that signs in twice, or asks the service to read
 * its method as another, can't be told and is such a request.
 */
export function accountRequest(args: Record<string, unknown>): AccountRequest | null {
  const headers = headersOf(args);
  const signIns = headers.filter(([name]) => name === "authorization");
  const token = signIns.length === 1 ? accountTokens().find((t) => new RegExp(`^Bearer\\s+${t.name.source}$`, "i").test(signIns[0][1].trim())) : undefined;
  if (!token || headers.some(([name]) => name.includes("method"))) return null;
  let url: URL;
  try { url = new URL(String(args.url)); } catch { return null; }
  if (url.protocol !== "https:" || url.port || ["access_token", "oauth_token", "key"].some((p) => url.searchParams.has(p)) || /%2f|%5c|\/\//i.test(url.pathname)) return null;
  const account = PRIVATE_ACCOUNTS[token.id];
  const address = `${url.hostname}${url.pathname.replace(/\/$/, "")}`;
  if (!account.api.test(address)) return null;
  return { label: account.label, delivery: deliveryOf(account, String(args.method || "GET").toUpperCase(), address, args), origin: url.origin, path: url.pathname };
}

const ENCODED = /[A-Za-z0-9_+/-]{24,}={0,2}/g;

/** An API answer as the model reads it: mail bodies out of base64, JSON's
 *  escapes and HTML's tags gone. "" when that adds nothing. */
export function readableAnswer(content: string): string {
  const bodies = (content.match(ENCODED) ?? [])
    .map((run) => Buffer.from(run, "base64url").toString("utf8"))
    .filter((text) => !/[\u0000-\u0008\u000e-\u001f]|\ufffd(?!$)/.test(text));
  const plain = content.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\[nrt]/g, " ").replace(/\\(["\\/])/g, "$1");
  const seen = [...bodies, ...(plain === content ? [] : [plain])];
  return seen.flatMap((text) => (/<[a-z!/]/i.test(text) ? [text, text.replace(/<[^>]*>/g, " ")] : [text])).join("\n");
}

/** Who already has the one message a request read: the addresses on its own
 *  header lines, never one written in its text. */
export function messageCorrespondents(account: AccountApi, args: Record<string, unknown>, content: string): string[] {
  let url: URL;
  try { url = new URL(String(args.url)); } catch { return []; }
  if (!account.message.test(url.pathname)) return [];
  const gmail = /"name":\s*"(?:From|To|Cc|Reply-To)",\s*"value":\s*("(?:[^"\\]|\\.)*")/gi;
  const outlook = /"address":\s*("(?:[^"\\]|\\.)*")/gi;
  return [gmail, outlook].flatMap((line) => [...content.matchAll(line)].map((m) => JSON.parse(m[1]) as string));
}
