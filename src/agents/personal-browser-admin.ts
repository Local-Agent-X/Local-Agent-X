/**
 * What the user sees and does about a personal agent's browser: which sites it
 * is signed in to, signing its own profile out of one site or of everything,
 * and the services it still reaches although their connector is off. The rules
 * of whose sign-ins an agent carries are in personal-browser.ts; this file is
 * where they meet the live browser.
 *
 * Signing an agent out never touches the user's own sign-ins or another
 * agent's: only an agent's own profile is ever named here.
 */
import { signedInSites, signOutOfSite, type SignedInSite } from "../browser/profile-sign-ins.js";
import { clearOwnBrowserProfile } from "../browser/job-browser-profile.js";
import { closeBrowser } from "../browser/index.js";
import { SIGNED_IN_BROWSER_PROFILE, type OwnBrowserProfile } from "../browser/session-owner-registry.js";
import { connectedConnectors } from "../integrations/connectors.js";
import { agentBindings } from "../session/agent-binding.js";
import type { PersonalAgentTemplate } from "./personal.js";
import { grantedConnectors } from "./personal-connectors.js";
import { browserOf, otherDoors, registrableSiteOf, type OtherDoor } from "./personal-browser.js";

const ownProfileOf = (agentId: string): OwnBrowserProfile => ({ kind: "agent", agentId });

export interface AgentBrowserState {
  mode: "own" | "shared";
  /** False when there is no desktop app to ask what a profile is signed in to. */
  listed: boolean;
  /** The sites its browser carries a sign-in for: its own profile's, or, on
   *  the shared sign-ins, the user's. */
  sites: SignedInSite[];
  /** The sites the user took away from it on the shared sign-ins. */
  blockedSites: string[];
  otherDoors: OtherDoor[];
}

export async function agentBrowserState(template: PersonalAgentTemplate): Promise<AgentBrowserState> {
  const browser = browserOf(template.personal);
  const sites = await signedInSites(browser.own ? ownProfileOf(template.id) : SIGNED_IN_BROWSER_PROFILE);
  const reachable = (sites ?? []).map((entry) => entry.site).filter((site) => !browser.blockedSites.includes(site));
  const on = new Set(grantedConnectors(template.personal).map((connector) => connector.id));
  return {
    mode: browser.own ? "own" : "shared",
    listed: sites !== null,
    sites: sites ?? [],
    blockedSites: template.personal.blockedSites ?? [],
    otherDoors: otherDoors(connectedConnectors().filter((connector) => !on.has(connector.id)), reachable),
  };
}

/** The agent's browser changed under it (whose sign-ins, a site signed out or
 *  taken away): close what its chat has open, so the next page opens as it is now. */
export async function closeAgentBrowser(agentId: string): Promise<void> {
  const chatId = agentBindings().chatOf(agentId);
  if (chatId) await closeBrowser(chatId);
}

/** Sign an agent's own profile out of everything. Also what a deleted agent's
 *  sign-ins get. */
export async function clearAgentBrowser(agentId: string): Promise<void> {
  await clearOwnBrowserProfile(ownProfileOf(agentId));
}

export type SignOutResult = { ok: true; site?: string; hosts?: string[] } | { ok: false; status: 400 | 409; error: string };

/** Sign an agent out of one site, or (no site) of everything. Refused for an
 *  agent on the shared sign-ins: those are the user's, and are not signed out
 *  to take a site away from one agent. */
export async function signAgentOut(template: PersonalAgentTemplate, target: { site: unknown } | "everything"): Promise<SignOutResult> {
  if (!browserOf(template.personal).own) {
    return { ok: false, status: 409, error: `${template.name} uses your sign-ins, which are not signed out from here. Take the site away from it instead, or give it its own sign-ins.` };
  }
  if (target === "everything") {
    await clearAgentBrowser(template.id);
    return { ok: true };
  }
  const site = typeof target.site === "string" ? registrableSiteOf(target.site) : undefined;
  if (!site) return { ok: false, status: 400, error: "site is required" };
  const hosts = await signOutOfSite(ownProfileOf(template.id), site);
  if (hosts === null) return { ok: false, status: 409, error: "Signing out of one site needs the desktop app. You can sign it out of everything instead." };
  await closeAgentBrowser(template.id);
  return { ok: true, site, hosts };
}
