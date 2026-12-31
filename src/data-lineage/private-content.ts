// Private content the agent has read: email bodies, the user's personal
// documents, and pages in the user's browser. Not secrets (those are the
// sensitive-read taint axis, taint.ts) and not untrusted input (external.ts):
// content that belongs to the user and should not leave for a destination the
// user never chose. A send that carries it to such a destination is not
// refused; the user is asked (tool-execution/private-content-gate.ts), and a
// yes is remembered here for that one source and destination. Like the other
// axes, only fingerprints are kept, never the text.
//
// Per session, process lifetime, like external ingestion. A session that reads
// past the hash budget drops its oldest entries first, so the newest reads are
// always covered. Pages have a budget of their own: a browsing session reads a
// page on every action, and under one budget two dozen pages would push out
// the email read before them.

import { createHash } from "node:crypto";
import { computeFingerprints, MAX_ENTRY_FINGERPRINTS, MAX_FINGERPRINT_CONTENT, type TaintEntry } from "./fingerprint.js";
import { findTaintInEntries } from "./payload-overlap.js";
import { declareProcessLocalState } from "../session/process-local-state.js";

// The fingerprints of 25 reads of the largest size one entry can have; of the
// longest pages a tool returns (about 11,000 each), 56.
const PRIVATE_HASH_BUDGET = 25 * MAX_ENTRY_FINGERPRINTS;
const SHOWN_LINK_BUDGET = 20_000;
const EMAIL_ADDRESS = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const LINK = /https?:\/\/[^\s<>"'`)\]]+/g;

/** Every email address written in `text`, lowercased: the bare address out of
 *  `Name <addr>`, `mailto:addr` and plain forms alike. */
export function addressesIn(text: string): string[] {
  return [...new Set((text.match(EMAIL_ADDRESS) ?? []).map((a) => a.toLowerCase()))];
}

/** A host as two reads of one site spell it: lowercased, without `www.`. */
export function bareHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

interface PrivateEntry extends TaintEntry {
  /** What the card calls it. */
  label: string;
  /** Which source a remembered yes is for. */
  key: string;
  /** Who already holds this content: the addresses on the one email it came
   *  from. Replying to them is not sharing it with anyone new. */
  correspondents: string[];
  /** Read in the user's browser. */
  page?: true;
  /** For a page: the host it was read from, which holds it already. */
  site?: string;
}

interface Pool { entries: PrivateEntry[]; hashes: number }

interface SessionPrivate {
  /** Emails and documents. */
  held: Pool;
  /** Pages read in the browser. */
  pages: Pool;
  seen: Set<string>;
  approved: Set<string>;
  /** Digests of the links pages showed (shownLinkDigest). */
  links: Set<string>;
  /** Files saved out of a private account, by path (rememberPrivateFile). */
  files: Map<string, string>;
  /** Sources put in the user's own account (rememberKeptInAccount). */
  kept: Map<string, PrivateContentMatch>;
}

const bySession = new Map<string, SessionPrivate>();
declareProcessLocalState("private reads", (sessionId) => hasPrivateReads(sessionId));

function stateOf(sessionId: string): SessionPrivate {
  let state = bySession.get(sessionId);
  if (!state) {
    state = { held: { entries: [], hashes: 0 }, pages: { entries: [], hashes: 0 }, seen: new Set(), approved: new Set(), links: new Set(), files: new Map(), kept: new Map() };
    bySession.set(sessionId, state);
  }
  return state;
}

export interface PrivateRead {
  /** What was read, as the card names it: "an email you read" or the document's path. */
  label: string;
  /** What one yes covers. A document is one source however often it is read;
   *  a read with no stable name of its own (an email) is its own source, so
   *  approving one email for a recipient does not approve every other one. */
  key?: string;
  correspondents?: readonly string[];
  /** The read is of the user's browser. `host`: the page it was read from,
   *  when the content is that page's (a history or tab list is no page's). */
  page?: { host?: string };
}

export interface PrivateContentMatch {
  label: string;
  key: string;
  correspondents: string[];
  /** Read in the user's browser. */
  page?: true;
  /** For a page: the host it was read from. */
  site?: string;
}

/** A link as a page shows it and a call names it: the sentence punctuation a
 *  page puts after an address is not part of it. */
function linksIn(text: string): string[] {
  return (text.match(LINK) ?? []).map((link) => link.replace(/[.,;:!?]+$/, ""));
}

const shownLinkDigest = (link: string): string => createHash("sha256").update(link).digest("hex").slice(0, 16);

function rememberShownLinks(state: SessionPrivate, content: string): void {
  for (const link of linksIn(content)) {
    state.links.add(shownLinkDigest(link));
    if (state.links.size > SHOWN_LINK_BUDGET) state.links.delete(state.links.values().next().value!);
  }
}

export function recordPrivateRead(sessionId: string, read: PrivateRead, content: string): void {
  if (!sessionId || !content) return;
  const fp = computeFingerprints(content, MAX_FINGERPRINT_CONTENT);
  if (fp.fingerprints.length === 0) return;
  const digest = createHash("sha256").update(content).digest("hex");
  const state = stateOf(sessionId);
  if (read.page) rememberShownLinks(state, content);
  if (state.seen.has(digest)) return;
  state.seen.add(digest);
  const pool = read.page ? state.pages : state.held;
  pool.entries.push({
    source: "user_data",
    // The overlap check reports one hit per target, so each read keeps its own:
    // two emails sharing a label must not answer for each other's recipients.
    target: digest,
    timestamp: Date.now(),
    runId: sessionId,
    fingerprints: fp.fingerprints,
    complete: fp.complete,
    label: read.label,
    key: read.key ?? digest,
    correspondents: (read.correspondents ?? []).map((c) => c.toLowerCase()),
    ...(read.page ? { page: true as const } : {}),
    ...(read.page?.host ? { site: bareHost(read.page.host) } : {}),
  });
  pool.hashes += fp.fingerprints.length;
  while (pool.hashes > PRIVATE_HASH_BUDGET && pool.entries.length > 1) {
    const dropped = pool.entries.shift()!;
    pool.hashes -= dropped.fingerprints.length;
    // A read dropped from the record can be recorded again.
    state.seen.delete(dropped.target);
  }
}

const fileKey = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

/** A download from a private account (a Drive file): opening it later, or
 *  attaching it, is private wherever it was saved. */
export function rememberPrivateFile(sessionId: string, path: string, label: string): void {
  if (sessionId && path) stateOf(sessionId).files.set(fileKey(path), label);
}

export function privateFileLabel(sessionId: string, path: string): string | null {
  return bySession.get(sessionId)?.files.get(fileKey(path)) ?? null;
}

/** Private text was put in the user's own account, which shows it to nobody.
 *  Sharing it from there names the item, not the text, so the call that does
 *  is judged as carrying these. */
export function rememberKeptInAccount(sessionId: string, sources: readonly PrivateContentMatch[]): void {
  for (const source of sources) stateOf(sessionId).kept.set(source.key, source);
}

export function keptInAccount(sessionId: string): PrivateContentMatch[] {
  return [...(bySession.get(sessionId)?.kept.values() ?? [])];
}

/** Changes whenever what findPrivateContent looks for does. */
export function privateReadsState(sessionId: string): string {
  const state = bySession.get(sessionId);
  if (!state) return "";
  return [state.held.entries.length, state.held.hashes, state.pages.entries.length, state.pages.hashes, ...state.seen].join();
}

/** Has this session read anything private? Lets a send skip working out its
 *  payload (a paste reads the OS clipboard) when nothing could match. */
export function hasPrivateReads(sessionId: string): boolean {
  const state = bySession.get(sessionId);
  return !!state && state.held.entries.length + state.pages.entries.length > 0;
}

/** The private reads whose bytes appear in `payload` (any decoded view), one per source. */
export function findPrivateContent(sessionId: string, payload: string): PrivateContentMatch[] {
  const state = bySession.get(sessionId);
  if (!state || !payload) return [];
  const entries = [...state.held.entries, ...state.pages.entries];
  const hits = new Set(findTaintInEntries(entries, payload).map((h) => h.target));
  const bySource = new Map<string, PrivateContentMatch>();
  for (const e of entries) {
    if (!hits.has(e.target) || bySource.has(e.key)) continue;
    bySource.set(e.key, { label: e.label, key: e.key, correspondents: [...e.correspondents], ...(e.page ? { page: true as const } : {}), ...(e.site ? { site: e.site } : {}) });
  }
  return [...bySource.values()];
}

/**
 * `payload` without the links to `host` that a page this session read showed,
 * whole and as written. Following such a link hands its site nothing but the
 * address the page gave: without this, opening a search result or any link by
 * its address would read as the page's text leaving for a site nobody named.
 * A link the call built itself (the page's text put into a query) was shown by
 * no page and stays, and so does a shown link on its way to any other host.
 */
export function withoutShownLinksTo(sessionId: string, payload: string, host: string): string {
  const links = bySession.get(sessionId)?.links;
  if (!links || links.size === 0) return payload;
  const target = bareHost(host);
  return payload.replace(LINK, (raw) => {
    const link = raw.replace(/[.,;:!?]+$/, "");
    let linkHost: string;
    try { linkHost = bareHost(new URL(link).hostname); } catch { return raw; }
    return linkHost === target && links.has(shownLinkDigest(link)) ? raw.slice(link.length) : raw;
  });
}

/** The payload without any address on `host`: what is left once a site's
 *  own addresses, which it already knows, are taken out. */
export function withoutLinksTo(payload: string, host: string): string {
  const target = bareHost(host);
  return payload.replace(LINK, (raw) => {
    const link = raw.replace(/[.,;:!?]+$/, "");
    try { return bareHost(new URL(link).hostname) === target ? raw.slice(link.length) : raw; } catch { return raw; }
  });
}

const shareKey = (sourceKey: string, destinationKey: string): string => `${sourceKey}\n${destinationKey}`;

/** The user approved sending this source to this destination: later sends of
 *  it there, in this session, are not asked about again. */
export function rememberPrivateShare(sessionId: string, sourceKey: string, destinationKey: string): void {
  stateOf(sessionId).approved.add(shareKey(sourceKey, destinationKey));
}

export function privateShareApproved(sessionId: string, sourceKey: string, destinationKey: string): boolean {
  return bySession.get(sessionId)?.approved.has(shareKey(sourceKey, destinationKey)) ?? false;
}

/** What one session read goes with text it hands another session (one
 *  personal agent asking another, and the answer back): the receiver's sends
 *  are then checked against it too. Returns how many reads were carried:
 *  emails and documents, and pages read in the browser, each into its own
 *  pool. Only what restricts is carried. What the user approved sharing in one
 *  session, and the links a page showed it, stay with that session: a yes is
 *  for the session that asked, and a link is one that session was shown. */
export function propagatePrivateContent(fromSessionId: string, toSessionId: string): number {
  const from = bySession.get(fromSessionId);
  if (!from || fromSessionId === toSessionId) return 0;
  if (from.held.entries.length + from.pages.entries.length + from.files.size + from.kept.size === 0) return 0;
  const to = stateOf(toSessionId);
  for (const [path, label] of from.files) to.files.set(path, label);
  for (const [key, source] of from.kept) to.kept.set(key, source);
  let carried = 0;
  for (const [source, pool] of [[from.held, to.held], [from.pages, to.pages]] as const) {
    for (const entry of source.entries) {
      if (to.seen.has(entry.target)) continue;
      to.seen.add(entry.target);
      pool.entries.push({ ...entry, runId: toSessionId });
      pool.hashes += entry.fingerprints.length;
      carried++;
    }
    while (pool.hashes > PRIVATE_HASH_BUDGET && pool.entries.length > 1) {
      const dropped = pool.entries.shift()!;
      pool.hashes -= dropped.fingerprints.length;
      to.seen.delete(dropped.target);
    }
  }
  return carried;
}

/** The same conversation goes on in another session (session/chat-goes-on.ts):
 *  what was read goes along, and so do the links pages showed, which are in the
 *  words it opens on. The user's yeses do not: the card promised one for the
 *  chat it was in, so the next session asks for itself. */
export function continuePrivateContent(fromSessionId: string, toSessionId: string): void {
  const from = bySession.get(fromSessionId);
  if (!from || fromSessionId === toSessionId) return;
  propagatePrivateContent(fromSessionId, toSessionId);
  const to = stateOf(toSessionId);
  for (const link of from.links) to.links.add(link);
}

export function clearPrivateContent(sessionId: string): void {
  bySession.delete(sessionId);
}
