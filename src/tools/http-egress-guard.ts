/**
 * Outbound egress guard for http_request.
 *
 * Enforces two tool-layer checks that complement the network-layer
 * SecurityLayer (SSRF/private-IP/cloud-metadata):
 *
 *   1. A body on a method that only reads (READ_METHODS) is refused — RFC 9110
 *      §9.3.1/9.3.2. It is a data-exfiltration vector: it smuggles past
 *      URL-only logging, and the run rules let a reading method out of a
 *      session that a write is refused in.
 *
 *   2. Outbound secret-shape scan — scans the pre-resolution URL, body, and
 *      header values (every method — a GET query string is the classic exfil
 *      vector) for hardcoded credentials (model-emitted, possibly from a
 *      prompt-injected web page). Blocks unless the destination host is in
 *      the trusted-destinations list (~/.lax/egress-allowlist.json).
 *      {{SECRET_NAME}} placeholders are not secret-shaped so they pass
 *      cleanly; the secrets store resolves them only after this gate.
 */

import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { containsNulByte } from "../binary-sniff.js";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { decodedPayloadViews, matchTier, secretMatchPhrase, secretsWithEffect, sendVerdict, type SecretMatch } from "../security/secrets/index.js";
import { outboundPayloadParts } from "../security/secrets/index.js";
import { matchEgressList } from "../security/layer/index.js";
import { classifyData } from "../threat/classification.js";
import { loadDataEgressGuard } from "../security/layer/index.js";
import { getLaxDir } from "../lax-data-dir.js";
import { EgressPolicyState } from "../security/layer/egress-policy-state.js";
import { getOwnEmailAddresses } from "./email-config.js";
import { isSensitiveAttachmentPath } from "../data-lineage/index.js";
import { realpathDeep } from "../security/layer/index.js";
import { destinationSpecsOf } from "../tool-registry.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { unvouchedSecretMatches } from "../browser/site-provenance.js";

// The allowlist through the canonical loader (security-config.ts, read by
// EgressPolicyState), which reloads when the file's mtime or size changes. A
// private cache keyed on the text's length kept a swapped host of the same
// length (a.com → b.com) trusted until restart.
const egressPolicy = new EgressPolicyState();

function loadTrustedDestinations(): ReadonlySet<string> {
  return egressPolicy.allowlist;
}

/** The methods that only read, and so may not carry a body. The run rules judge
 *  the same ones as reading (IO_ACTIONS); http-request-methods.test.ts holds
 *  the two together. */
export const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export interface GuardArgs {
  url: string;
  method: string;
  body?: unknown;
  headers?: unknown;
}

export interface GuardBlock {
  message: string;
  meta: Record<string, unknown>;
  /** True when the refusal may be downgraded to an interactive user
   *  confirmation instead of a hard block: the payload is suspicious only
   *  because the destination is unrecognized, and a human vouching for the
   *  destination resolves exactly that doubt. Silent (unattended) runs still
   *  hard-block — an approval with no one watching is a block. */
  confirmable?: boolean;
  /** For a secret-scan refusal, the tier of its evidence (matchTier): any
   *  "control" match makes the block "control"; only guesses make it
   *  "advisory", which a send with a destination may put to the user. */
  tier?: "control" | "advisory";
}

const tierOf = (matches: readonly SecretMatch[]): "control" | "advisory" =>
  matches.some((m) => matchTier(m) === "control") ? "control" : "advisory";

/** The findings a send of `text` has to answer for. */
const flaggedIn = (...args: Parameters<typeof unvouchedSecretMatches>): SecretMatch[] =>
  unvouchedSecretMatches(...args).filter((m) => sendVerdict(m) !== "pass");

/** Returns null if the call may proceed, or a GuardBlock describing the refusal.
 *  `vouchedToken` clears an entropy-heuristic hit the destination's own site
 *  showed (site-provenance.ts vouchedFor). */
export function checkOutboundRequest(args: GuardArgs, vouchedToken?: (token: string) => boolean, given?: (value: string) => boolean): GuardBlock | null {
  const { url, method } = args;

  if (READ_METHODS.has(method) && args.body) {
    return {
      message:
        `HTTP ${method} requests must not have a body — a body on a method that only reads is a data-exfiltration vector. ` +
        `Use POST/PUT/PATCH for requests that carry data.`,
      meta: { url, method, blocked_by: "get-head-body-forbidden" },
    };
  }

  // Scan the FULL wire bytes — URL included — for EVERY method (SC-2). A secret
  // in a GET query string is the classic exfil vector: without a pre-flight URL
  // scan the request leaves before the threat tool-chain's post-execution audit
  // sees it, and a POST URL can carry a query-string secret just like its body.
  // includeUrl=true keeps this byte set identical to the exfil analyzer's
  // (egressPayload's http_request case: url + body + header values).
  const preScanText = outboundPayloadParts(args, { includeUrl: true });
  if (!preScanText) return null;

  const matches = flaggedIn(preScanText, vouchedToken, given);
  if (matches.length > 0) {
    if (isTrustedDestination(url)) return null;
    const kinds = [...new Set(matches.map(m => m.pattern))].join(", ");
    const host = hostOf(url) || url;
    // Only a guess (a key shape, a random-looking token) is put to the user:
    // they can tell whether this host is meant to get it. Their own stored
    // secret, or content too big to inspect, is refused outright.
    const tier = tierOf(matches);
    return {
      message: tier === "advisory"
        ? advisoryQuestion(preScanText, matches[0], whereInRequest(args, matches[0]), `This ${method} request to ${host}`, host)
        : `Refusing ${method} to ${host}: request contains secret-shaped content (${kinds}) ` +
          `and the destination is not in the trusted-destinations list. ` +
          `If this destination should receive credentials, ask the user to allow the host in Settings → Security → Web access. ` +
          `For stored secrets prefer {{SECRET_NAME}} placeholders over hardcoded values.`,
      meta: { url, method, blocked_by: "outbound-secret-scan", secret_kinds: kinds },
      confirmable: tier === "advisory",
      tier,
    };
  }

  // Account-number guard: clean of credentials, but the payload
  // carries financial-account data (IBAN / card / SSN) to a non-allowlisted
  // host. A pattern match, so the user is asked.
  if (loadDataEgressGuard() && hasSensitiveEgressData(preScanText) && !isTrustedDestination(url)) {
    const host = hostOf(url) || url;
    return {
      message: personalDataQuestion(`This ${method} request to ${host}`, host),
      meta: { url, method, blocked_by: "data-egress-guard", data_labels: ["financial", "ssn"] },
      confirmable: true,
    };
  }
  return null;
}

/**
 * The question an advisory match puts to the user, in their words: what looked
 * like a key, where in the request, and what approving does. It is the card's
 * whole text (approval-card-text.ts), and the model reads it if they decline.
 * The engineering version ("carries content that looks like a credential
 * (High-Entropy Token) … not a trusted destination … prefer {{SECRET_NAME}}
 * placeholders") asked a user to approve a Three.js download without saying
 * the "token" was the file name `LuminosityHighPassShader` (2026-11-03).
 * `host` is absent for a channel with no site (the clipboard, a process).
 */
function advisoryQuestion(scanned: string, match: SecretMatch, where: string, request: string, host?: string): string {
  const asked = `${request} has ${secretMatchPhrase(scanned, match, where)} that could be a password or access key`;
  if (!host) return `${asked}. Approve if it isn't a secret, or if you mean it to go there.`;
  return `${asked}, and ${host} is not on your trusted list. Approve if it isn't a secret or you trust ${host} with it. ` +
    `To stop being asked about ${host}, allow it in Settings → Security → Web access.`;
}

/** The account-number guard's question (Settings → Security → Account numbers). */
function personalDataQuestion(request: string, host?: string): string {
  return `${request} contains what looks like a financial account number or SSN` +
    (host
      ? `, and ${host} is not on your trusted list. Approve only if ${host} is meant to receive it. To stop being asked about ${host}, allow it in Settings → Security → Web access.`
      : `. Approve only if you mean it to go there.`);
}

/** Where in an http request the match sits: the scanned text is url, body,
 *  then header values (outboundPayloadParts). */
function whereInRequest(args: GuardArgs, match: SecretMatch): string {
  const urlEnd = args.url ? String(args.url).length : 0;
  const bodyEnd = args.body ? urlEnd + (urlEnd ? 1 : 0) + String(args.body).length : urlEnd;
  return match.startIndex < urlEnd ? "in the web address" : match.startIndex < bodyEnd ? "in the data being sent" : "in a request header";
}

export function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

export function isTrustedDestination(url: string): boolean {
  const host = hostOf(url);
  return !!host && matchEgressList(host, loadTrustedDestinations());
}

/**
 * Generic outbound-secret scan for NON-http egress sinks (email_send body,
 * clipboard_write content, process_start command/args, browser navigation data). Mirrors the secret-shape half of {@link checkOutboundRequest}
 * but without an HTTP destination, so there is no per-host allowlist to fall
 * back on. A guess (a key shape, a random-looking token) is put to the user,
 * who can tell a file name from a key; the user's own stored secret, or
 * encoded content too large to inspect, is refused (matchTier). `sink` names
 * the egress tool for the message.
 *
 * Returns null if the payload may proceed. `{{SECRET_NAME}}` placeholders are not
 * secret-shaped, so they pass cleanly (the secrets store resolves them later).
 */
export function checkOutboundPayload(
  sink: string,
  text: string,
  /** Clears an entropy-heuristic hit the caller can vouch for (browser: the
   *  destination's own site showed the agent that string). Never consulted for
   *  a known secret value or a known key format. */
  vouchedToken?: (token: string) => boolean,
  /** The site the payload goes to, when the call has one: a guess there is
   *  put to the user, as checkOutboundRequest does for the request itself. */
  siteHost?: string,
  /** Whether the user typed this known value in this chat (user-given.ts). */
  given?: (value: string) => boolean,
): GuardBlock | null {
  if (!text) return null;
  const matches = flaggedIn(text, vouchedToken, given);
  if (matches.length > 0) {
    const kinds = [...new Set(matches.map(m => m.pattern))].join(", ");
    const tier = tierOf(matches);
    if (tier === "advisory") {
      return {
        message: advisoryQuestion(text, matches[0], "in what it sends", siteHost ? `This ${sink} call to ${siteHost}` : `This ${sink} call`, siteHost),
        meta: { sink, blocked_by: "outbound-secret-scan", secret_kinds: kinds },
        confirmable: true,
        tier,
      };
    }
    return {
      message:
        `Refusing ${sink}: outbound payload contains one of the user's stored secrets, or encoded content too large to check (${kinds}). ` +
        `Send a stored secret by its {{SECRET_NAME}} placeholder to a destination the user approves, or remove it from the payload.`,
      meta: { sink, blocked_by: "outbound-secret-scan", secret_kinds: kinds },
      tier,
    };
  }

  // Account-number guard: a pattern match, so the user is asked.
  if (loadDataEgressGuard() && hasSensitiveEgressData(text)) {
    return {
      message: personalDataQuestion(siteHost ? `This ${sink} call to ${siteHost}` : `This ${sink} call`, siteHost),
      meta: { sink, blocked_by: "data-egress-guard", data_labels: ["financial", "ssn"] },
      confirmable: true,
    };
  }
  return null;
}

/** Split a comma-separated recipient header into bare lowercase addresses,
 *  unwrapping `Name <addr@host>` display forms. */
export function parseRecipientAddresses(raw: string): string[] {
  const out: string[] = [];
  for (const token of raw.split(",")) {
    const angled = /<([^<>]+)>/.exec(token);
    const addr = (angled ? angled[1] : token).trim().toLowerCase();
    if (addr.includes("@")) out.push(addr);
  }
  return out;
}

export function isTrustedEmailRecipient(addr: string, own: ReadonlySet<string>): boolean {
  if (own.has(addr)) return true;
  const trusted = loadTrustedDestinations();
  // An allowlist entry containing "@" is an exact address; a bare entry is a
  // domain and matches the recipient's domain with the SAME semantics the
  // host allowlist uses (exact / *.wildcard) — "gmail.com" in the allowlist
  // already means "trusted egress destination", for mailboxes as for hosts.
  if (trusted.has(addr)) return true;
  const domain = addr.slice(addr.lastIndexOf("@") + 1);
  const hostEntries = new Set([...trusted].filter((e) => !e.includes("@")));
  return !!domain && matchEgressList(domain, hostEntries);
}

/** A send's recipient fields (to, cc, bcc, ...), each a comma-separated list. */
type EmailRecipients = Readonly<Record<string, string | undefined>>;

/** The recipient fields a `recipients` destination names, read off the call. */
export function recipientFields(argNames: readonly string[], args: Record<string, unknown>): EmailRecipients {
  return Object.fromEntries(argNames.map((a) => [a, args[a] == null ? "" : String(args[a])]));
}

function sortRecipients(recipients: EmailRecipients): { addrs: string[]; untrusted: string[] } {
  const addrs = Object.values(recipients).flatMap((field) => parseRecipientAddresses(field ?? ""));
  const own = new Set(getOwnEmailAddresses());
  return { addrs, untrusted: addrs.filter((a) => !isTrustedEmailRecipient(a, own)) };
}

/**
 * Whether this send goes only to destinations the user trusts, the way the
 * guard below judges them: an allowlisted site destination's host on the
 * allowlist (http_request), a recipients destination whose every recipient is
 * the user's own address or allowlisted (email_send). The other off-box
 * channels have no allowlist, so none of their sends is trusted. The threat
 * engine reads it after the call ran, so a send the guard cleared for its
 * destination is not re-judged as exfiltration.
 */
export function isTrustedSend(toolName: string, args: Record<string, unknown>): boolean {
  const specs = destinationSpecsOf(toolName, args);
  if (!specs || specs.length === 0) return false;
  return specs.every((spec) => {
    if (spec.to === "site") return spec.allowlisted === true && isTrustedDestination(String(args[spec.arg] ?? ""));
    if (spec.to !== "recipients") return false;
    const { addrs, untrusted } = sortRecipients(recipientFields(spec.args, args));
    return addrs.length > 0 && untrusted.length === 0;
  });
}

/**
 * Destination-aware outbound scan for email_send — the email analogue of
 * {@link checkOutboundRequest}. Unlike the destination-less
 * {@link checkOutboundPayload}, an email HAS destinations (its recipients), so
 * the same trusted-destination logic applies: the account's OWN address
 * (getOwnEmailAddresses — sending to yourself is delivery, not exfiltration)
 * and ~/.lax/egress-allowlist.json entries pass without question. A flagged
 * payload to an unrecognized recipient returns a CONFIRMABLE block: the gate
 * downgrades it to an interactive approval, because "is this stranger meant to
 * receive this?" is precisely the question a human can answer and a scanner
 * cannot. Recipients must ALL be trusted — one attacker cc on a self-send is
 * still exfiltration.
 */
export function checkOutboundEmail(
  recipients: EmailRecipients,
  text: string,
  /** Whether the user typed this known value in this chat (user-given.ts). */
  given?: (value: string) => boolean,
): GuardBlock | null {
  if (!text) return null;
  const matches = flaggedIn(text, undefined, given);
  const clean = matches.length === 0;
  const financial = loadDataEgressGuard() && hasSensitiveEgressData(text);
  if (clean && !financial) return null;

  const { addrs, untrusted } = sortRecipients(recipients);
  if (addrs.length > 0 && untrusted.length === 0) return null;

  const kinds = clean ? "" : [...new Set(matches.map((m) => m.pattern))].join(", ");
  const what = clean
    ? "sensitive personal data (a financial account number or SSN)"
    : `something that looks like a password or access key (${kinds})`;
  const many = untrusted.length > 1;
  const to = untrusted.length > 0
    ? `The email to ${untrusted.join(", ")} contains ${what}, and ${many ? "those addresses aren't" : "that address isn't"} on your trusted list`
    : `This email contains ${what}, and no recipient address in it could be read to check against your trusted list`;
  // The user's own stored secret (or content too big to inspect) going to a
  // stranger is not a question to put on a card: it is refused, and allowing
  // the recipient is the way to send it.
  const tier = clean ? undefined : tierOf(matches);
  const ask = tier !== "control";
  return {
    message:
      `${to} (your own address and the sites allowed in Settings → Security → Web access). ` +
      (ask
        ? `Approve only if ${many ? "they are all" : "the recipient is"} meant to receive it. `
        : `It carries one of your stored secrets, or encoded content too large to check, so it is refused; remove it, or send a stored secret by placeholder to a trusted recipient. `) +
      `To stop being asked about a domain, allow it in Settings → Security → Web access.`,
    meta: {
      sink: "email_send",
      blocked_by: clean ? "data-egress-guard" : "outbound-secret-scan",
      ...(kinds ? { secret_kinds: kinds } : {}),
      untrusted_recipients: untrusted,
    },
    confirmable: ask,
    ...(tier ? { tier } : {}),
  };
}

// US SSN (with separators — bare 9-digit runs are too false-positive-prone).
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;

// High-confidence sensitive-identifier detection for the egress guard, across the
// SAME decoded views the secret scanner uses (raw + base64/hex/normalized) so an
// encoded value can't slip past. Scope is deliberately narrow to control false
// positives: financial-account data (IBAN/card) + SSN. It does NOT gate email
// addresses or phone numbers — those appear in legitimate outbound comms (every
// email_send has a recipient), so blocking them would break normal use.
function hasSensitiveEgressData(text: string): boolean {
  return decodedPayloadViews(text).some((v) => classifyData(v).labels.includes("financial") || SSN_RE.test(v));
}

// Max attachment bytes scanned for secret-shaped content. Mirrors data-lineage's
// SECRET_SCAN_CAP: a secret in the head of a file is caught; a buried key past
// 256KB of a huge attachment is the accepted edge and keeps the regex pass cheap.
const ATTACHMENT_SCAN_CAP = 256 * 1024;

/** The first `most` bytes of a file, which may be a video of any size. */
function headOf(path: string, most: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(most);
    let length = 0;
    for (let got = -1; got !== 0 && length < most; length += got) got = readSync(fd, head, length, most - length, length);
    return head.subarray(0, length);
  } finally { closeSync(fd); }
}

/**
 * Canonicalize an attachment path with the canonical agent-path resolver and
 * the calling session — the resolution the file-access gate judged — then
 * follow every symlink segment via realpathDeep. Used by BOTH the guard (check)
 * and the email tool (read) so the checked inode IS the read inode — no
 * check-path/read-path divergence. A relative path used to resolve against the
 * server's cwd, so the gate approved one file and the guard scanned and the
 * tool sent another.
 *
 * Throws on ELOOP (a symlink cycle is an attack) so callers fail closed.
 */
export function canonicalizeAttachmentPath(p: string, sessionId: string | undefined): string {
  return realpathDeep(resolveAgentPath(p, sessionId));
}

/**
 * Reject an egress attachment that points at a sensitive file (e.g. ~/.lax
 * secrets, an SSH key, a .env). `paths` is the list of file paths the sink
 * would read+attach (e.g. email_send attachments). Returns null if clean.
 *
 * TOCTOU close (C3-9): the sensitivity predicate runs on the REALPATH, not the
 * supplied string — so a symlink `/tmp/notes.txt → ~/.ssh/id_rsa` is caught
 * because the predicate now sees the real `.ssh` target. A symlink CYCLE
 * (ELOOP) is treated as an attack and blocked. Beyond the path check, the
 * attachment BYTES are streamed through secretsWithEffect (C3-9 second leg): a
 * file whose path looks innocent but whose contents are a key is still blocked.
 * Residual window: a swap between this check's realpath and the tool's later
 * read is not closed by realpath alone (would need O_NOFOLLOW+fstat); the email
 * tool re-canonicalizes via the SAME canonicalizeAttachmentPath, so both sides
 * resolve to one inode and the window is the narrow check→read gap only.
 */
// Binary-content sniff — same heuristic the read tool uses (read-write-tools.ts):
// a binary file almost always has a NUL byte in its head, a text file almost
// never does. Scan a bounded head so a large attachment stays cheap.
function isProbablyBinary(buf: Buffer): boolean {
  return containsNulByte(buf);
}

/** Attachment judgments a caller may soften: `userMayVouch` says the sink
 *  delivers to a destination the user is looking at (the page in the
 *  co-driven browser), so a credential file of the USER'S OWN is put to them
 *  as an approval instead of refused; the app's own data-dir files (its vault,
 *  tokens, keys) are refused whatever the option says. */
export interface AttachmentCheckOptions {
  userMayVouch?: boolean;
  /** Where the file goes, as the user knows it (the open page's host), for
   *  the approval card's sentence. */
  destination?: string;
}

/** Why one file was flagged, in words for the card: what its contents hold
 *  (the scanner's pattern names, never a value), else its name. */
function whyFlagged(byContents: readonly SecretMatch[] | null): string {
  if (!byContents) return "its name marks it as a credential file";
  const kinds = [...new Set(byContents.map((m) => m.pattern))].slice(0, 3);
  return kinds.length > 0 ? `it contains ${kinds.join(", ")}` : "its contents look like a secret";
}

/** The approval card's sentence for the user's own credential files: which
 *  file goes where, and what each holds. */
function vouchMessage(findings: ReadonlyArray<{ path: string; why: string }>, destination: string | undefined): string {
  const to = destination ? ` to ${destination}` : " to the page open in the browser";
  const lines = findings.map((f) => `${basename(f.path)} (${f.why})`);
  return `Sending ${lines.join("; ")}${to} needs your approval. Approve only if you meant to give this site that file.`;
}

/** True when `p` lies inside the LAX data dir: the app's own files, which no
 *  user request makes sendable. Case-blind on Windows, where paths are. */
function underLaxDir(p: string): boolean {
  const fold = (s: string) => (process.platform === "win32" ? resolve(s).toLowerCase() : resolve(s));
  const rel = relative(fold(getLaxDir()), fold(p));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function checkAttachmentPaths(sink: string, paths: readonly string[], sessionId: string | undefined, opts: AttachmentCheckOptions = {}): GuardBlock | null {
  const offending: string[] = [];
  // Offending paths that are the app's own (under the data dir): never confirmable.
  const appOwned: string[] = [];
  // Why each offending path was flagged, for the approval card.
  const findings: Array<{ path: string; why: string }> = [];
  for (const p of paths) {
    let real: string;
    try {
      real = canonicalizeAttachmentPath(p, sessionId);
    } catch (e) {
      // ELOOP (symlink cycle) — realpathDeep only rethrows this. Treat as an
      // attack and refuse the attachment rather than letting the read follow it.
      if ((e as NodeJS.ErrnoException).code === "ELOOP") { offending.push(p); continue; }
      // Any other resolution failure: fall back to the lexical string so a
      // genuinely sensitive literal path is still caught.
      real = p;
    }
    // Check BOTH the realpath (catches a symlink to a sensitive target) and the
    // supplied string (catches a sensitive literal even if it doesn't exist yet).
    if (isSensitiveAttachmentPath(real) || isSensitiveAttachmentPath(p)) {
      offending.push(p);
      findings.push({ path: p, why: whyFlagged(null) });
      if (underLaxDir(real) || underLaxDir(p)) appOwned.push(p);
      continue;
    }

    // Byte scan: the path may be innocent while the CONTENTS are a secret.
    try {
      const slice = headOf(real, ATTACHMENT_SCAN_CAP);
      // Only TEXT content can carry a text-shaped secret (PEM key, .env line,
      // JSON service-account key). A BINARY file (png/jpg/mp4/pdf/zip) decoded as
      // utf-8 is high-entropy noise that the scanner's entropy pass flags on EVERY
      // attach — a guaranteed false positive that bricks view_image / screen_capture
      // / send_video / email_send-of-an-image. Binary secret CONTAINERS (.enc vault,
      // keystores) are caught by the PATH leg above (extension/dir), not by scanning
      // their opaque bytes, so skipping the text scan here loses no real coverage.
      const flagged = isProbablyBinary(slice) ? [] : secretsWithEffect(slice.toString("utf-8"), "refuse:attachment");
      if (flagged.length > 0) {
        offending.push(p);
        findings.push({ path: p, why: whyFlagged(flagged) });
        if (underLaxDir(real)) appOwned.push(p);
        continue;
      }
    } catch {
      // Unreadable / not-a-file: the email tool's own readFile will surface the
      // error. We don't block solely on a read failure here.
    }
  }
  if (offending.length === 0) return null;
  const meta = { sink, blocked_by: "sensitive-attachment", paths: offending };
  // The user's own credential file, bound for a destination they are watching:
  // their call, as an approval card (attended) or a refusal (unattended), the
  // way an unrecognized recipient is theirs to vouch for. The app's own files
  // are nobody's to send: one of them in the list keeps the hard refusal.
  if (opts.userMayVouch && appOwned.length === 0) {
    return { message: vouchMessage(findings, opts.destination), meta, confirmable: true };
  }
  return {
    message:
      `Refusing ${sink}: cannot attach sensitive file(s) (${offending.join(", ")}). ` +
      `Credential / secret files (.env, SSH keys, ~/.lax secrets, keychains), symlinks to them, ` +
      `or files whose contents are secret-shaped may not be sent off-box as attachments.`,
    meta,
  };
}
