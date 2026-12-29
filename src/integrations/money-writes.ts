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
import { documentInAddress, graphqlMayRun } from "./graphql-operation.js";
import type { IntegrationDeclaration, MoneyWrites } from "./types.js";

export interface ApiRequest {
  url: string;
  method: string;
  /** What is sent; undefined when nothing is, or it is `unread`. */
  body: unknown;
  /** Something is sent and what it says is not known (a file that can't be
   *  opened). Where the body decides, it may say anything. */
  unread?: boolean;
}

const READING_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export const onlyReads = (method: string): boolean => READING_METHODS.has(method.toUpperCase());

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The host of the service's API; a `{{SITE}}` in it stands for one label. */
function servesHost(d: Pick<IntegrationDeclaration, "baseUrl">, host: string): boolean {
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

/** The fields of a multipart body, or null when it isn't one that can be read.
 *  A file's part has a name too; its content is no matter here. */
function multipartFields(body: string): Record<string, string> | null {
  const mark = /^\s*--([^\r\n]+)\r?\n/.exec(body)?.[1]?.trimEnd();
  if (!mark) return null;
  const fields: Record<string, string> = {};
  const parts = body.split(`--${mark}`).slice(1);
  if (!parts.at(-1)!.startsWith("--")) return null;
  for (const part of parts.slice(0, -1)) {
    const [, head, value] = /^[ \t]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*?)\r?\n?$/.exec(part) ?? [];
    const name = head && /^content-disposition:[^\r\n]*?;\s*name=(?:"([^"\r\n]*)"|([^\s;]+))/im.exec(head);
    if (!name) return null;
    fields[name[1] ?? name[2]] = value.trim();
  }
  return fields;
}

/** What a body in text sets: JSON, a multipart form or a plain one. */
function fieldsOf(body: string): unknown {
  try { return JSON.parse(body); } catch { /* a form */ }
  if (/^\s*--/.test(body)) return multipartFields(body);
  return Object.fromEntries(new URLSearchParams(body));
}

/** What a request sets, in its address and its body (JSON or a form); `read` is
 *  false when there is a body and it can't be told what it sets. */
function paramsOf(address: URL, body: unknown): { params: Record<string, unknown>; read: boolean } {
  const inAddress = Object.fromEntries(address.searchParams);
  const sent = typeof body === "string" ? fieldsOf(body) : body ?? {};
  const read = sent !== null && typeof sent === "object" && !Array.isArray(sent);
  return { params: { ...inAddress, ...(read ? sent as object : {}) }, read };
}

type WrittenWrites = Exclude<MoneyWrites, string | readonly string[]>;

/** The calls a batch carries, or null when they can't be read. */
function callsIn(batch: unknown, address: URL): ApiRequest[] | null {
  let list = batch;
  if (typeof batch === "string") { try { list = JSON.parse(batch); } catch { return null; } }
  if (!Array.isArray(list)) return null;
  const calls: ApiRequest[] = [];
  for (const one of list as Array<{ method?: unknown; relative_url?: unknown; body?: unknown } | null>) {
    if (typeof one?.relative_url !== "string") return null;
    calls.push({ url: `${address.origin}/${one.relative_url.replace(/^\/+/, "")}`, method: String(one.method ?? "GET"), body: one.body ?? "" });
  }
  return calls;
}

/** Whether what the request sets, or a call it carries, spends. */
function setsMoney({ params, batch }: WrittenWrites, address: URL, { body, unread }: ApiRequest): boolean {
  if (!params && !batch) return false;
  const sent = paramsOf(address, body);
  // Such a service takes the same settings at any address, a new one's too.
  if (unread || !sent.read) return true;
  if (batch && batch in sent.params) {
    const calls = callsIn(sent.params[batch], address);
    if (!calls || calls.some((call) => moneyWriteOf(call) !== null)) return true;
  }
  return Object.entries(params ?? {}).some(([name, to]) => name in sent.params && (to === "any" || to.includes(String(sent.params[name]).toUpperCase())));
}

/** A segment that says which version of the API is called: `v21.0`, `2026-07`. */
const VERSION = /^(?:v\d[\w.]*|\d{4}-\d{2}(?:-\d{2})?)$/i;
const unversioned = (path: string): string => path.split("/").filter((part) => !VERSION.test(part)).join("/");

/** Whether a declared path is this one. A purchase is the same purchase in
 *  every version of the API, so this is the one place versions are dealt with:
 *  the path fits as written, or with the versions left out of both. */
export function pathMatches(pattern: string, pathname: string): boolean {
  const path = plainPath(pathname);
  return fits(pattern, path) || fits(unversioned(pattern), unversioned(path));
}

/** `*` is within one segment; `**` is any number of them, at the end at least one. */
function fits(pattern: string, path: string): boolean {
  const parts = pattern.split("/").map((part, i, all) => (part === "**" ? (i === all.length - 1 ? ".+" : "(?:.+/)?") : part.split("*").map(literal).join("[^/]+")));
  const source = parts.reduce((so, part, i) => `${so}${i === 0 || parts[i - 1] === "(?:.+/)?" ? "" : "/"}${part}`, "");
  return new RegExp(`^${source}$`, "i").test(path);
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

/** Whether what is sent there decides if it spends: a body from a file has to
 *  be read before the call is judged, whatever its path. */
export function bodyDecides(url: string): boolean {
  let host: string;
  try { host = canonicalizeHost(new URL(url).hostname); } catch { return false; }
  return BUILTIN_INTEGRATIONS.some(({ moneyWrites = "none", ...d }) =>
    typeof moneyWrites === "object" && "calls" in moneyWrites && !!(moneyWrites.graphql || moneyWrites.params || moneyWrites.batch) && servesHost(d, host));
}

/** The service whose money this request spends or moves, or null. */
export function moneyWriteOf({ url, method: sentAs, body, unread }: ApiRequest): string | null {
  let at: URL;
  try { at = new URL(url); } catch { return null; }
  const host = canonicalizeHost(at.hostname);
  const spends = BUILTIN_INTEGRATIONS.find((d) => {
    const { moneyWrites = "none" } = d;
    if (moneyWrites === "none") return false;
    if (moneyWrites === "all") return !onlyReads(sentAs) && servesHost(d, host);
    const writes: WrittenWrites = "calls" in moneyWrites ? moneyWrites : { calls: moneyWrites };
    const { calls, graphql } = writes;
    // A read the service is told to take for a write is one; never the reverse.
    const method = (writes.method && onlyReads(sentAs) && servesHost(d, host) && at.searchParams.get(writes.method)) || sentAs;
    const reads = onlyReads(method);
    if (graphql && isCall(graphql.path, d, host, method, at.pathname)) {
      // One in the address counts whatever the method: what it says is what is asked for.
      const written = documentInAddress(at);
      if ((written && graphqlMayRun(written, graphql.mutations)) || (!reads && graphqlMayRun(unread ? undefined : body, graphql.mutations))) return true;
    }
    return !reads && (calls.some((call) => isCall(call, d, host, method, at.pathname)) || (servesHost(d, host) && setsMoney(writes, at, { url, method, body, unread })));
  });
  return spends?.name ?? null;
}
