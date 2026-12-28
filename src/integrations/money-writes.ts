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
import { graphqlMayRun } from "./graphql-operation.js";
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

/** `*` is within one segment; `**` is any number of them, at the end at least one. */
export function pathMatches(pattern: string, pathname: string): boolean {
  const parts = pattern.split("/").map((part, i, all) => (part === "**" ? (i === all.length - 1 ? ".+" : "(?:.+/)?") : part.split("*").map(literal).join("[^/]+")));
  const source = parts.reduce((path, part, i) => `${path}${i === 0 || parts[i - 1] === "(?:.+/)?" ? "" : "/"}${part}`, "");
  return new RegExp(`^${source}$`, "i").test(plainPath(pathname));
}

/** A call as a declaration writes it: `[METHOD ]path`, or a whole address. */
export function parseMoneyCall(call: string): { method?: string; host?: string; path: string } {
  const [, method, host, path] = /^(?:([A-Z]+) )?(?:https:\/\/([^/]+))?(\/.*)$/.exec(call)!;
  return { ...(method ? { method } : {}), ...(host ? { host } : {}), path };
}

function isCall(call: string, d: IntegrationDeclaration, host: string, method: string, pathname: string): boolean {
  const want = parseMoneyCall(call);
  return (want.host ? want.host === host : servesHost(d, host)) && (!want.method || want.method === method.toUpperCase()) && pathMatches(want.path, pathname);
}

/** The service whose money this request spends or moves, or null. */
export function moneyWriteOf({ url, method, body }: ApiRequest): string | null {
  if (onlyReads(method)) return null;
  let at: URL;
  try { at = new URL(url); } catch { return null; }
  const host = canonicalizeHost(at.hostname);
  const spends = BUILTIN_INTEGRATIONS.find((d) => {
    const { moneyWrites = "none" } = d;
    if (moneyWrites === "none") return false;
    if (moneyWrites === "all") return servesHost(d, host);
    const { calls, graphql } = "calls" in moneyWrites ? moneyWrites : { calls: moneyWrites, graphql: undefined };
    return calls.some((call) => isCall(call, d, host, method, at.pathname))
      || (graphql !== undefined && isCall(graphql.path, d, host, method, at.pathname) && graphqlMayRun(body, graphql.mutations));
  });
  return spends?.name ?? null;
}
