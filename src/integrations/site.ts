/**
 * The addresses of an integration that lives at the user's own site (a
 * Shopify store, an Atlassian site): its declared `baseUrl` and token server
 * with the user's value in place of {{name}}. Every reader of an address goes
 * through here: Settings' Test, the agent's instructions, a personal agent's
 * connector, the install's web-access allow and the token exchange.
 */
import type { IntegrationConfig, IntegrationSite } from "./types.js";

type SiteSubject = Pick<IntegrationConfig, "builtin" | "baseUrl" | "site" | "siteValue">;

/** Whether `value` is an address the site accepts: the declared pattern
 *  matched against the whole value. */
export function siteValueFits(site: IntegrationSite, value: string): boolean {
  return new RegExp(`^(?:${site.pattern})$`).test(value);
}

/** `template` with the user's site in place of {{name}}. Null while a site
 *  integration has no fitting value, so no address is ever half-built. A
 *  custom integration's site is ignored: it may not choose where a value goes. */
export function siteUrl(config: SiteSubject, template: string): string | null {
  const site = config.builtin ? config.site : undefined;
  if (!site) return template;
  const value = config.siteValue;
  if (!value || !siteValueFits(site, value)) return null;
  return template.split(`{{${site.name}}}`).join(value);
}

/** The integration's base URL, resolved; null while its site is unset. */
export function baseUrlOf(config: SiteSubject): string | null {
  return siteUrl(config, config.baseUrl);
}
