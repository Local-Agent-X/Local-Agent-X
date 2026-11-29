/**
 * The sites a personal agent may learn from without asking. A chat that has
 * read outside content asks before it saves to memory or to the agent's notes
 * (tool-execution/require-approval.ts), because a page could slip in text
 * dressed up as a note. An agent whose work runs on one site the user trusts
 * (Invo entering invoices in Thrive) would ask on every save; the user can
 * name that site here instead, for this agent only.
 *
 * A trusted site is one the agent works on (the owner, 2026-11-29: "If this
 * agent will use it in its workflows ... it should be safe"). On it, without a
 * card: saving what the session learned, when EVERY outside source it read is
 * a trusted site (tool-execution/require-approval.ts); sending the user's
 * private content there (private-content-gate.ts); and submitting its forms,
 * Apply, Save, Confirm (tools/browser-tools/agent-gates.ts). Deleting, paying,
 * sending a message and publishing still ask, there too. The planted-
 * instruction floor still stops the agent acting on its own after a page that
 * looks like it carries instructions (injection-exposure.ts), trusted or not.
 */
import { registrableSiteOf } from "./personal-browser.js";

const SITES_MAX = 100;

/** A site as the trust list keeps it: its registrable domain. A name with no
 *  dot (a tool's name, "localhost") is not a site anyone can trust here. */
function trustableSite(entry: string): string | undefined {
  const site = registrableSiteOf(entry);
  return site && site.includes(".") ? site : undefined;
}

/** The trust list in `value`, each entry reduced to its site, once. */
export function parseTrustedSites(value: unknown): string[] | { error: string } {
  if (!Array.isArray(value) || value.some((site) => typeof site !== "string")) return { error: "trustedSites is a list of sites" };
  if (value.length > SITES_MAX) return { error: `an agent can trust ${SITES_MAX} sites at most` };
  const sites: string[] = [];
  for (const entry of value as string[]) {
    if (!entry.trim()) continue;
    const site = trustableSite(entry);
    if (!site) return { error: `"${entry}" is not a site` };
    if (!sites.includes(site)) sites.push(site);
  }
  return sites;
}

/** The sites behind what a session read, each once, for a card to offer to
 *  trust; undefined when any source is not a site (an email, a read that
 *  named no site): such a session can never stop asking, so nothing is offered. */
export function sitesOfSources(sources: readonly string[]): string[] | undefined {
  const sites: string[] = [];
  for (const source of sources) {
    const site = trustableSite(source);
    if (!site) return undefined;
    if (!sites.includes(site)) sites.push(site);
  }
  return sites;
}

/** Did the session read only trusted sites? `sources` is what it read
 *  (data-lineage/external.ts externalSourcesOf: hosts, or a tool's name for a
 *  read that named no site). Nothing read, or nothing trusted: false. */
export function readOnlyTrustedSites(trusted: readonly string[], sources: readonly string[]): boolean {
  if (trusted.length === 0 || sources.length === 0) return false;
  return sources.every((source) => {
    const site = trustableSite(source);
    return !!site && trusted.includes(site);
  });
}
