/**
 * A personal agent's browser. Every agent has one. By default it carries its
 * own sign-ins: a profile of the agent's, shared by its chat and its runs,
 * with none of the user's logins in it (browser/session-owner-registry.ts).
 * The user can give an agent the shared sign-ins instead, the ones every
 * ordinary chat browses with, and switch back later; the agent's own profile
 * is kept while it is on the shared ones.
 *
 * Taking a site away from an agent:
 *   - on its own sign-ins, the user signs it out of that site
 *     (browser/profile-sign-ins.ts), which touches no other profile;
 *   - on the shared sign-ins there is nothing of the agent's to sign out, so
 *     the site is blocked for this agent instead: it may not open it, and may
 *     not read or act on a page of it it lands on
 *     (tools/browser-tools/agent-gates.ts). That is a rule on the agent's
 *     browser tool. It does not stop a page of another site, which the agent
 *     is on, from making its own requests to the blocked site.
 */
import { registrableDomain } from "../browser/registrable-domain.js";
import type { BoundAgentBrowser } from "../session/agent-binding.js";
import { toolsTagged } from "../tool-registry.js";
import type { PersonalAgentBlock } from "./types.js";

const SITES_MAX = 200;

/** The tools that drive a browser: every personal agent holds them. */
export function browserToolNames(): string[] {
  return toolsTagged("web-browse");
}

export function browserOf(personal: PersonalAgentBlock): BoundAgentBrowser {
  return { own: personal.browser !== "shared", blockedSites: personal.browser === "shared" ? personal.blockedSites ?? [] : [] };
}

/** A site as the block list keeps it: the registrable domain of a host or a
 *  URL ("mail.google.com", "https://mail.google.com/x" → "google.com"); the
 *  host itself where it has none (an IP, "localhost"). Undefined: not a site. */
export function registrableSiteOf(hostOrUrl: string): string | undefined {
  const raw = hostOrUrl.trim().toLowerCase();
  if (!raw) return undefined;
  let host = raw;
  try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).hostname; } catch { return undefined; }
  host = host.replace(/^www\./, "").replace(/\.$/, "");
  if (!host) return undefined;
  return registrableDomain(host) ?? host;
}

export function parseBrowserMode(value: unknown): "own" | "shared" | { error: string } {
  return value === "own" || value === "shared" ? value : { error: 'browser is "own" (its own sign-ins) or "shared" (yours)' };
}

/** The block list in `value`, each entry reduced to its site, once. */
export function parseBlockedSites(value: unknown): string[] | { error: string } {
  if (!Array.isArray(value) || value.some((site) => typeof site !== "string")) return { error: "blockedSites is a list of sites" };
  if (value.length > SITES_MAX) return { error: `an agent can be blocked from ${SITES_MAX} sites at most` };
  const sites: string[] = [];
  for (const entry of value as string[]) {
    const site = registrableSiteOf(entry);
    if (!site) return { error: `"${entry}" is not a site` };
    if (!sites.includes(site)) sites.push(site);
  }
  return sites;
}

/** The blocked site this address is on, for this agent's browser; undefined
 *  when it is on none, or is not an address. */
export function blockedSiteOf(browser: BoundAgentBrowser, url: unknown): string | undefined {
  if (typeof url !== "string" || browser.blockedSites.length === 0) return undefined;
  const site = registrableSiteOf(url);
  return site && browser.blockedSites.includes(site) ? site : undefined;
}

export const blockedSiteRefusal = (site: string): string =>
  `the user took ${site} away from this agent: it may not open that site. Do not try another way in; tell the user what you needed there.`;

/** Why this browser call may not be made: it names an address on a site the
 *  user took away from this agent. */
export function browserCallRefusal(personal: PersonalAgentBlock, args: Record<string, unknown>): string | undefined {
  const site = blockedSiteOf(browserOf(personal), args.url);
  return site ? blockedSiteRefusal(site) : undefined;
}

/** What the agent is told about its browser. */
export function browserIdentityLine(personal: PersonalAgentBlock): string {
  return personal.browser === "shared"
    ? "Your browser carries the user's own sign-ins. Sites the user took away from you are refused; do not look for another way in."
    : "Your browser has sign-ins of its own, separate from the user's: a site you are not signed in to shows its login page. When a job needs you signed in somewhere, open that page and ask the user to sign in there in the browser pane. Never ask for a password in chat.";
}

/** A service an agent still reaches although its connector is off for it: its
 *  browser is signed in to the service's site. */
export interface OtherDoor {
  connectorId: string;
  name: string;
  site: string;
}

/**
 * The other doors open to an agent: each connector that is off for it whose
 * service the agent's browser is signed in to. `signedIn` is the sites its
 * browser carries a sign-in for (its own profile's, or on the shared sign-ins
 * the user's, less the sites taken away from it).
 */
export function otherDoors(
  off: ReadonlyArray<{ id: string; name: string; signInSites: readonly string[] }>,
  signedIn: readonly string[],
): OtherDoor[] {
  const doors: OtherDoor[] = [];
  for (const connector of off) {
    const site = connector.signInSites.find((candidate) => signedIn.includes(candidate));
    if (site) doors.push({ connectorId: connector.id, name: connector.name, site });
  }
  return doors;
}
