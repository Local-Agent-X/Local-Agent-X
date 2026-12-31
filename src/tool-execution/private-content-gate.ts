// Private content leaving for someone new: ask, never silently send and never
// refuse. A send that carries bytes of an email, a personal document or a page
// in the user's browser that the agent read, to a destination the user did
// not choose, is how a prompt
// injection turns "summarize my inbox" into "mail my statements to a
// stranger". The user is asked once (the approval card; an unattended run is
// refused, so a silent run can never approve its own leak).
//
// A personal document attached to a send counts too, read or not.
//
// A destination counts as chosen when it is the user's own address, on the
// trusted-destinations list (~/.lax/egress-allowlist.json), for content from
// one email, someone already on that email, or, for a page, the site it was
// read from and any site it reaches only as a link the page showed. In the
// user's own chat it
// also counts when the user named it there (an address, or a host the page is
// on or under), or when the user already approved sending that same source to
// that same address or host this session: a ten-field form filled from one
// resume asks once, not ten times. Neither of those last two reaches an
// unattended run, whose "user" row may be a mission prompt or another model's
// delegation.
//
// A request signed in as the user's own mail, calendar and files account is
// judged by who it reaches, not by the service's host (accountSend below).
//
// Which calls are sends, what they carry and where it goes:
// private-content-destinations.ts.

import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { CONTINUE } from "./context.js";
import {
  addressesIn, bareHost, findPrivateContent, hasPrivateReads, keptInAccount, privateShareApproved, rememberKeptInAccount, rememberPrivateShare, withoutLinksTo, withoutShownLinksTo,
  type PrivateContentMatch,
} from "../data-lineage/private-content.js";
import { isTrustedDestination, isTrustedEmailRecipient } from "../tools/http-egress-guard.js";
import { getOwnEmailAddresses } from "../tools/email-config.js";
import { ownerNaming, type OwnerNaming } from "./unnamed-delete-gate.js";
import { andList } from "./ask-texts.js";
import { addAsk, SWITCH_SETTLES, trustedSiteSettles } from "./standing-asks.js";
import { boundAgentFreedoms, boundAgentReadOnlyTrusted } from "../session/agent-binding.js";
import { registrableDomain } from "../browser/registrable-domain.js";
import { destinationsOf, payloadOf, sendsOffBox, type PrivateGateDeps } from "./private-content-destinations.js";
import { describeDestination, destinationKey, recipients, type Destination } from "./send-destinations.js";
import { accountRequest, signedInAddresses } from "../integrations/private-accounts.js";
import { UnreadableClipboardError } from "./private-content-computer.js";
import { egressPayload } from "./egress-payload.js";
import { BROWSER_LISTS_KEY, privateDocument } from "./private-read-record.js";
import { isPairedMachineTool } from "../mcp-client/tool-facts.js";

export type { PrivateGateDeps } from "./private-content-destinations.js";

interface Share { sourceKey: string; destinationKey: string }

/** The pairs this call's card asked about, collected by the approval phase on a yes. */
const pendingShares = new WeakMap<ToolCallContext, Share[]>();

/** Did the user write this page's host, or a host it sits under, as a host of
 *  its own: not inside a longer name ("notacme.com", "acme.com.evil.net") and
 *  not as the domain of an email address. A sibling never counts: naming
 *  calendar.google.com does not name script.google.com, another tenant's
 *  host on the same platform. A public suffix ("com", "github.io") is no
 *  one's host, so it names nothing under it. */
function namedSite(named: readonly string[], host: string): boolean {
  const page = bareHost(host);
  const site = registrableDomain(page);
  return named.some((name) => page === name || (site !== null && page.endsWith(`.${name}`) && registrableDomain(name) === site));
}

/** The destinations a text names: by their address, or their site. It is taken apart
 *  once, and only when what it would have to hold is in it at all. */
function destinationsNamedIn(text: string): (d: Destination) => boolean {
  const lowered = text.toLowerCase();
  let addresses: Set<string> | undefined;
  let hosts: string[] | undefined;
  return (d) => {
    if (d.kind === "email") return lowered.includes(d.address.toLowerCase()) && (addresses ??= new Set(addressesIn(text))).has(d.address);
    if (d.kind !== "site" || !lowered.includes(registrableDomain(bareHost(d.host)) ?? bareHost(d.host))) return false;
    hosts ??= lowered.split(/[^a-z0-9.@-]+/).map((token) => bareHost(token.replace(/\.+$/, ""))).filter((name) => name && !name.includes("@"));
    return namedSite(hosts, d.host);
  };
}

/** `naming`: what the user named anywhere in this chat, asked where the delete gate
 *  asks it, in their own words only: not in a harness row, outside text, a paste or
 *  what the page or the app wrote in their message. An address they named for their
 *  own request is not one they chose for someone else's. Null in an unattended run,
 *  so nothing there counts as named. `text` is what the call sends. */
interface Judge { naming: OwnerNaming<Destination> | null; own: ReadonlySet<string>; attended: boolean; sessionId: string; text: string }

const userNamed = (d: Destination, j: Judge): boolean => j.naming?.named(d) ?? false;

/** Chosen for every source alike: the user's own, trusted, or named by the user. */
function chosenDestination(d: Destination, j: Judge): boolean {
  switch (d.kind) {
    case "email": return isTrustedEmailRecipient(d.address, j.own) || userNamed(d, j);
    case "site": return isTrustedDestination(d.url) || userNamed(d, j);
    // The tool sends only to chats the user authorized in Settings.
    case "chat": return true;
    default: return false;
  }
}

/** A page's text reaching a site that has it already: the host it was read
 *  from, or a site it reaches only as a link the page itself showed to that
 *  site (private-content.ts withoutShownLinksTo). Typing a page's own text
 *  into its search box, or opening a result by its address, shares nothing. */
function pageTextAlreadyThere(m: PrivateContentMatch, d: Destination, j: Judge): boolean {
  if (!m.page || d.kind !== "site") return false;
  if (m.site !== undefined && m.site === bareHost(d.host)) return true;
  const rest = withoutShownLinksTo(j.sessionId, j.text, d.host);
  return rest !== j.text && !findPrivateContent(j.sessionId, rest).some((left) => left.key === m.key);
}

/** An address from the browser's tabs, history or bookmarks going to its own
 *  site: opening a Thrive page found in the open tabs tells Thrive nothing it
 *  does not have. Asked about anyway, it read as "send your browsing history
 *  to Thrive?" and the user could not tell what was being asked (2026-11-30).
 *  Only this source is judged on what is left; anything else the text
 *  carries (an email inside a query string) is its own match, judged apart. */
function ownAddressFromLists(m: PrivateContentMatch, d: Destination, j: Judge): boolean {
  if (m.key !== BROWSER_LISTS_KEY || d.kind !== "site") return false;
  const rest = withoutLinksTo(j.text, d.host);
  return rest !== j.text && !findPrivateContent(j.sessionId, rest).some((left) => left.key === m.key);
}

function chosenFor(m: PrivateContentMatch, d: Destination, j: Judge): boolean {
  if (d.kind === "email" && m.correspondents.includes(d.address)) return true;
  if (pageTextAlreadyThere(m, d, j)) return true;
  if (ownAddressFromLists(m, d, j)) return true;
  const key = destinationKey(d);
  return j.attended && key !== null && privateShareApproved(j.sessionId, m.key, key);
}

/** The private sources this call would send. A paste whose clipboard cannot be
 *  read may carry any of them, so it counts as a source of its own. Only a
 *  paste reads the clipboard, and the window it lands in is never remembered,
 *  so a yes for it covers that one call. */
async function sourcesSent(ctx: ToolCallContext, deps: PrivateGateDeps, sessionId: string): Promise<{ text: string; matches: PrivateContentMatch[] }> {
  if (!hasPrivateReads(sessionId)) return { text: "", matches: [] };
  let text: string;
  try {
    text = await payloadOf(ctx, deps);
  } catch (e) {
    if (e instanceof UnreadableClipboardError) return { text: "", matches: [{ label: "the clipboard (the check could not read it)", key: "", correspondents: [] }] };
    throw e;
  }
  return { text, matches: text.trim() ? findPrivateContent(sessionId, text) : [] };
}

/** The user's own documents this call attaches. An attachment sends the whole
 *  file, read or not, so each is a source of its own, keyed by its path as a
 *  read of it is. */
function documentsAttached(ctx: ToolCallContext, sessionId: string): PrivateContentMatch[] {
  const out: PrivateContentMatch[] = [];
  for (const path of egressPayload(ctx.tc.name, ctx.args, sessionId).attachmentPaths) {
    const doc = privateDocument(path, sessionId);
    if (doc) out.push({ ...doc, correspondents: [] });
  }
  return out;
}

interface Sent { text: string; matches: PrivateContentMatch[]; places: Destination[] }

/** What a call to the user's own account carries and who gets it; null for
 *  every other call. The address it goes to only names an item that is in the
 *  account already (a Drive file's id), so its path is not text leaving. */
async function accountSend(ctx: ToolCallContext, deps: PrivateGateDeps, sessionId: string): Promise<Sent | null> {
  const request = ctx.tc.name === "http_request" ? accountRequest(ctx.args) : null;
  if (!request) return null;
  const { delivery } = request;
  if (delivery.to === "nobody") return { text: "", matches: [], places: [] };
  const text = (await payloadOf(ctx, deps)).replace(request.origin + request.path, "");
  const matches = [...findPrivateContent(sessionId, text), ...documentsAttached(ctx, sessionId)];
  if (delivery.to === "account") {
    rememberKeptInAccount(sessionId, matches);
    return { text, matches: [], places: [] };
  }
  const known = new Set(matches.map((m) => m.key));
  const carried = [...matches, ...keptInAccount(sessionId).filter((m) => !known.has(m.key))];
  const places: Destination[] = delivery.to === "people" ? recipients(delivery.fields)
    : [{ kind: "service", name: `${request.label}, where others may see it` }];
  return { text, matches: carried, places };
}

export async function privateContentGate(ctx: ToolCallContext, deps: PrivateGateDeps = {}): Promise<PhaseOutcome> {
  pendingShares.delete(ctx);
  const sessionId = ctx.sessionId || "default";
  if (!sendsOffBox(ctx.tc.name)) return CONTINUE;
  // Another Agent X this machine paired with is the owner's own for private
  // content, both ways (the owner's answer to Q3): no card here, but the mark
  // travels with the request, so that machine's gate asks before the text goes
  // anywhere else from there (mcp-serve/peer-turn.ts). Marked whoever runs the
  // call, a personal agent set free included: the mark is that machine's
  // protection, not this one's.
  if (isPairedMachineTool(ctx.tc.name)) {
    if ((await sourcesSent(ctx, deps, sessionId)).matches.length > 0) ctx.args._privateRequest = "true";
    return CONTINUE;
  }
  // A personal agent the user set free to share private content is not asked
  // (session/agent-binding.ts); every other session, and every other agent, is.
  if (boundAgentFreedoms(ctx.sessionId)?.[SWITCH_SETTLES["private-content"]]) return CONTINUE;
  const inAccount = await accountSend(ctx, deps, sessionId);
  const sent = inAccount ?? await sourcesSent(ctx, deps, sessionId);
  const matches = inAccount ? inAccount.matches : [...sent.matches, ...documentsAttached(ctx, sessionId)];
  if (matches.length === 0) return CONTINUE;
  const attended = ctx.callContext === "local";
  const naming = attended ? ownerNaming(ctx, "chat", destinationsNamedIn) : null;
  const j: Judge = { naming, own: new Set([...getOwnEmailAddresses(), ...signedInAddresses()]), attended, sessionId, text: sent.text };
  // A site the user trusts this personal agent to work on (its settings'
  // Trusted sites) is a destination the user chose: Invo entering a PDF's
  // invoice into Thrive is the job (agents/personal-trusted-sites.ts).
  const fresh = (inAccount?.places ?? await destinationsOf(ctx, deps)).filter((d) => !chosenDestination(d, j) && !(d.kind === "site" && trustedSiteSettles({ kind: "private-content" }) && boundAgentReadOnlyTrusted(sessionId, [d.host])));

  const sources = new Set<string>();
  const dests = new Set<string>();
  // The destinations a yes is remembered for, as the card names them.
  const remembered = new Set<string>();
  // One of each, to look for in the chat.
  const asking = new Map<string, Destination>();
  const shares: Share[] = [];
  for (const d of fresh) {
    for (const m of matches) {
      if (chosenFor(m, d, j)) continue;
      const name = describeDestination(d);
      sources.add(m.label);
      if (!dests.has(name)) asking.set(name, d);
      dests.add(name);
      const key = destinationKey(d);
      if (!key) continue;
      shares.push({ sourceKey: m.key, destinationKey: key });
      remembered.add(name);
    }
  }
  if (dests.size === 0) return CONTINUE;
  pendingShares.set(ctx, shares);

  // The question first, in the user's terms: the card used to open with the
  // tool's name and "which you have not chosen", and read as a second ask for
  // a send the user had just asked for (2026-11-10). What it asks is whether
  // the address the agent found is the right one. One that is in the chat, but not
  // in the user's own words, is said to be, so the card does not read as wrong.
  const one = dests.size === 1;
  const found = naming && !naming.askedByOther ? naming.onlyIn([...asking.values()]) : new Map<Destination, string>();
  const elsewhere = new Map([...asking].flatMap(([name, d]) => (found.has(d) ? [[name, found.get(d)!] as const] : [])));
  const places = new Set(elsewhere.values());
  const unnamed = elsewhere.size === dests.size && places.size === 1
    ? `${one ? "That address is" : "Those addresses are"} only in ${[...places][0]}`
    : `You haven't named ${one ? "that address" : "those addresses"} ${naming?.askedByOther ? "for this request, which someone else sent" : "in this chat"}`
      + (elsewhere.size > 0 ? ` (${[...elsewhere].map(([name, where]) => `${name} is only in ${where}`).join("; ")})` : "");
  const reason = `Send text from ${andList([...sources])} to ${andList([...dests])}? `
    + `${unnamed}, so check ${one ? "it is" : "they are"} where you meant this to go. `
    + (remembered.size > 0
      ? `A yes also lets the agent send it to ${andList([...remembered])} again in this chat.`
      : "A yes covers this one send only.");
  addAsk(ctx, "private-content", reason);
  return CONTINUE;
}

/** The user approved this call: its card's source/destination pairs stop asking for the session. */
export function rememberApprovedPrivateShares(ctx: ToolCallContext): void {
  for (const s of pendingShares.get(ctx) ?? []) rememberPrivateShare(ctx.sessionId || "default", s.sourceKey, s.destinationKey);
  pendingShares.delete(ctx);
}
