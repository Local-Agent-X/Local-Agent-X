/**
 * Settings' Test for an HTTP integration: the one read its declaration names
 * (`check`), sent with the credential where `auth` says it goes, and an answer
 * that says why it failed.
 *
 * The route used to probe the first GET endpoint with its {placeholders}
 * blanked out, which called `/users//tweets` for X, `/pages/` for Notion and a
 * search with no query for Spotify and eBay, so a good token read as broken;
 * and it trusted HTTP 200, which Slack sends for a bad token too.
 *
 * Only the integration's own credentials are ever placed: a built-in's, or a
 * custom integration's primary. A custom integration's base URL and headers
 * are authored over the network, and resolving any {{NAME}} would make this
 * button send any stored secret anywhere.
 */
import { canonicalFetch } from "../tools/web-egress.js";
import { outboundStartingHeaders } from "../tools/http-request-transport.js";
import { credentialHeader, keptSecretName, otherHeaders } from "./auth.js";
import { freshenAppTokens, type AppTokenVault } from "./app-tokens.js";
import { baseUrlOf } from "./site.js";
import type { IntegrationConfig } from "./types.js";

export interface ConnectionCheckResult {
  ok: boolean;
  status?: number;
  statusText?: string;
  /** Why it failed, in words for the user. */
  reason?: string;
}

/** The address Test reads: the declared check, or for a custom integration
 *  without one, its first GET endpoint that needs no parameters. */
function checkUrl(config: IntegrationConfig, base: string): string | null {
  if (config.check) return base + config.check.path + (config.check.query ? `?${config.check.query}` : "");
  const plain = config.endpoints.find((e) => e.method === "GET" && !e.path.includes("{"));
  return plain ? base + plain.path : null;
}

/** What an HTTP status means for a credential, in words. A 403 whose answer
 *  says the token itself is bad (Vercel's `invalidToken`) is a rejection, not
 *  a missing permission; a 404 on an address the user typed is that address. */
function statusReason(service: string, status: number, answer: Record<string, unknown>, typedAddress: boolean): string {
  const said = vendorSaid(answer);
  const because = said ? ` ${service} said: "${said}".` : "";
  const badToken = (answer.error as { invalidToken?: unknown } | undefined)?.invalidToken === true;
  if (status === 401 || badToken) return `${service} rejected the credential. Check you copied the right value (and the whole of it).${because}`;
  if (status === 403) return `${service} accepted the credential but refused this read: it lacks a permission or scope, or your plan with ${service} doesn't include it.${because}`;
  if (status === 404 && typedAddress) return `${service} has no page at the address LAX checks. Check the site address you gave at setup.${because}`;
  if (status === 404) return `${service} has no page at the address LAX checks. This is a bug in the integration, not your credential.${because}`;
  if (status === 429) return `${service} is rate-limiting requests. Try again in a minute.`;
  if (status >= 500) return `${service} had a server error (HTTP ${status}). Try again later.`;
  return `${service} answered HTTP ${status}.${because}`;
}

/** The longest explanation a failed answer may add to the reason. */
const SAID_MAX = 200;

/** The explanation a failed answer carries, where services put one: GitHub's
 *  and Resend's `message`, Google's and Stripe's `error.message`, OAuth's
 *  `error_description`, Atlassian's `errorMessage`, `errors[0].message`. */
function vendorSaid(answer: Record<string, unknown>): string {
  const error = answer.error as { message?: unknown } | string | undefined;
  const first = Array.isArray(answer.errors) ? (answer.errors[0] as { message?: unknown } | undefined) : undefined;
  const found = [
    typeof error === "object" ? error?.message : undefined,
    answer.error_description, answer.message, answer.errorMessage, first?.message,
    typeof error === "string" ? error : undefined,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (!found) return "";
  const line = found.trim().replace(/\s+/g, " ");
  return line.length > SAID_MAX ? `${line.slice(0, SAID_MAX)}…` : line;
}

/** A failed answer's body as an object, or `{}` when it is not JSON. */
async function failedAnswer(res: { text(): Promise<string> }): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await res.text());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The reason a service gave inside a 200 that was not a yes: Slack's
 *  `error`, Cloudflare's and GraphQL's `errors[0].message`. */
function reasonGiven(answer: Record<string, unknown>): string {
  if (typeof answer.error === "string") return answer.error;
  const first = Array.isArray(answer.errors) ? (answer.errors[0] as { message?: unknown } | undefined) : undefined;
  return typeof first?.message === "string" ? first.message : "no reason given";
}

export async function checkConnection(config: IntegrationConfig, vault: AppTokenVault): Promise<ConnectionCheckResult> {
  const base = baseUrlOf(config);
  if (!base) return { ok: false, reason: `${config.name} needs its address. Set it up again in Settings.` };
  const url = checkUrl(config, base);
  if (!url) return { ok: false, reason: `${config.name} declares no way to check its credential.` };
  const kept = keptSecretName(config);
  if (kept) {
    const [failed] = await freshenAppTokens([kept], vault);
    if (failed) return { ok: false, reason: failed };
  }
  // The agent's own starting headers, so a header a service refuses fails
  // here as it would for the agent (Discord and a browser user agent).
  const headers: Record<string, string> = { ...outboundStartingHeaders(url), ...otherHeaders(config) };
  const sent = credentialHeader(config);
  if (sent) {
    const own = new Set(kept ? [kept] : config.builtin ? config.credentials.map((c) => c.name) : [config.secretName]);
    headers[sent.header] = sent.value.replace(/\{\{(\w+)\}\}/g, (match, name: string) => (own.has(name) ? vault.get(name) ?? match : match));
  }
  const post = config.check?.body !== undefined;
  if (post) headers["Content-Type"] = "application/json";
  try {
    const res = await canonicalFetch(url, { headers, timeoutMs: 10_000, ...(post ? { method: "POST", body: config.check!.body } : {}) });
    if (!res.ok) {
      const reason = statusReason(config.name, res.status, await failedAnswer(res), config.site !== undefined);
      return { ok: false, status: res.status, statusText: res.statusText, reason };
    }
    if (config.check?.okField) {
      let answer: Record<string, unknown> = {};
      try { answer = JSON.parse(await res.text()); } catch { /* not JSON: judged below */ }
      if (!answer[config.check.okField]) {
        return { ok: false, status: res.status, statusText: res.statusText, reason: `${config.name} turned the credential down (${reasonGiven(answer)}).` };
      }
    }
    return { ok: true, status: res.status, statusText: res.statusText };
  } catch (error) {
    return { ok: false, reason: `Couldn't reach ${config.name}: ${(error as Error).message}` };
  }
}
