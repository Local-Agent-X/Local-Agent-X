/**
 * Which calls to a connected service spend or move money, for the services
 * LAX ships a connector for. Each says so itself (`moneyWrites` on its
 * declaration, required by builtins/declarations.test.ts); this reads it for
 * one request. The declarations are read whether or not the connector is set
 * up: a key pasted into the vault reaches the same API.
 *
 * A service that is a payment company is known by its host
 * (net/payment-companies.ts), connector or not. This is for the ones that are
 * something else and also sell: a shop's admin, a domain registrar, a phone
 * number.
 */
import { canonicalizeHost } from "../security/layer/ip-classification.js";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { graphqlBodyReadsOnly } from "./graphql-operation.js";
import type { IntegrationDeclaration } from "./types.js";

export interface ApiRequest {
  url: string;
  method: string;
  /** What is sent; undefined when it can't be read here (a file). */
  body: unknown;
}

const READING_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export const onlyReads = (method: string): boolean => READING_METHODS.has(method.toUpperCase());

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The host of the service's API; a `{{SITE}}` in it stands for one label. */
function servesHost(d: IntegrationDeclaration, host: string): boolean {
  const own = /^https:\/\/([^/]+)/.exec(d.baseUrl)?.[1]?.toLowerCase();
  if (!own) return false;
  const pattern = own.split(/\{\{\w+\}\}/).map(literal).join("[^.]+");
  return new RegExp(`^${pattern}$`).test(host);
}

/** The path as a server reads it: decoded, one slash at a time, no format suffix. */
function plainPath(pathname: string): string {
  let path = pathname;
  try { path = decodeURIComponent(pathname); } catch { /* judged as written */ }
  return path.replace(/\/{2,}/g, "/").replace(/\/$/, "").replace(/\.json$/i, "");
}

/** `*` is one segment; a final `**` is anything below. */
export function pathMatches(pattern: string, pathname: string): boolean {
  const source = pattern.split("/").map((part) => (part === "**" ? ".+" : part === "*" ? "[^/]+" : literal(part))).join("/");
  return new RegExp(`^${source}$`, "i").test(plainPath(pathname));
}

/** The first segment of the API's own path ("admin"). */
const apiRootOf = (d: IntegrationDeclaration): string => d.baseUrl.split("/")[3] ?? "";

/** The service whose money this request spends or moves, or null. */
export function moneyWriteOf({ url, method, body }: ApiRequest): string | null {
  if (onlyReads(method)) return null;
  let at: URL;
  try { at = new URL(url); } catch { return null; }
  const host = canonicalizeHost(at.hostname);
  const spends = BUILTIN_INTEGRATIONS.find(({ moneyWrites = "none", ...d }) => {
    if (moneyWrites === "none" || !servesHost(d as IntegrationDeclaration, host)) return false;
    if (moneyWrites === "all") return true;
    // The rest of a shop's host is its storefront, open to anyone.
    if (moneyWrites === "all-but-graphql-queries") return pathMatches(`/${apiRootOf(d as IntegrationDeclaration)}/**`, at.pathname) && !graphqlBodyReadsOnly(body);
    return moneyWrites.some((pattern) => pathMatches(pattern, at.pathname));
  });
  return spends?.name ?? null;
}
