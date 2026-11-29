/**
 * A browser profile's sign-ins, site by site: which sites a profile is signed
 * in to, and signing one profile out of one site. Used for a personal agent's
 * browser (routes/agents/personal-browser.ts): the user sees what an agent's
 * own profile is signed in to and signs it out of a site without touching any
 * other profile.
 *
 * "Signed in" is read off the profile's cookies: a site is listed when any of
 * its hosts holds one, so a site that only remembers a preference is listed
 * too. The list is the desktop app's (the in-app browser's profiles); with no
 * desktop app to ask, the answer is null and the caller says so. Signing out
 * of everything works either way (job-browser-profile.ts).
 */
import { browserPartitionCookieHosts, browserPartitionSignOut } from "./bridge-client.js";
import { BridgeUnavailableError } from "./bridge-client-contract.js";
import { registrableDomain } from "./registrable-domain.js";
import { ownBrowserPartition, type BrowserProfile, type OwnBrowserProfile } from "./session-owner-registry.js";

export interface SignedInSite {
  /** The site: the registrable domain its hosts share, or the host itself. */
  site: string;
  /** The hosts of it that hold a cookie. */
  hosts: string[];
}

/** Hosts grouped under the site they belong to, sites in name order. */
export function groupBySite(hosts: readonly string[]): SignedInSite[] {
  const sites = new Map<string, string[]>();
  for (const host of hosts) {
    const site = registrableDomain(host) ?? host;
    sites.set(site, [...(sites.get(site) ?? []), host]);
  }
  return [...sites.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([site, grouped]) => ({ site, hosts: grouped.sort() }));
}

/** The sites this profile is signed in to; null when there is no desktop app to ask. */
export async function signedInSites(profile: BrowserProfile): Promise<SignedInSite[] | null> {
  try {
    return groupBySite(await browserPartitionCookieHosts(profile.kind === "signed-in" ? undefined : ownBrowserPartition(profile)));
  } catch (error) {
    if (error instanceof BridgeUnavailableError) return null;
    throw error;
  }
}

/** Sign a profile of its own out of one site (the site's host and everything
 *  under it). The hosts that were signed out; null with no desktop app to ask.
 *  The user's signed-in profile cannot be named here. */
export async function signOutOfSite(profile: OwnBrowserProfile, site: string): Promise<string[] | null> {
  try {
    return await browserPartitionSignOut(ownBrowserPartition(profile), [site]);
  } catch (error) {
    if (error instanceof BridgeUnavailableError) return null;
    throw error;
  }
}
