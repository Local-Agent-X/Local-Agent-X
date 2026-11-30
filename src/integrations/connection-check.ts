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

/** What an HTTP status means for a credential, in words. */
function statusReason(service: string, status: number): string {
  if (status === 401) return `${service} rejected the credential. Check you copied the right value (and the whole of it).`;
  if (status === 403) return `${service} accepted the credential but refused this read: it lacks a permission or scope, or your plan with ${service} doesn't include it.`;
  if (status === 404) return `${service} has no page at the address LAX checks. Check the address you gave; otherwise it is a bug in this integration, not your credential.`;
  if (status === 429) return `${service} is rate-limiting requests. Try again in a minute.`;
  if (status >= 500) return `${service} had a server error (HTTP ${status}). Try again later.`;
  return `${service} answered HTTP ${status}.`;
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
  const headers: Record<string, string> = { ...otherHeaders(config) };
  const sent = credentialHeader(config);
  if (sent) {
    const own = new Set(kept ? [kept] : config.builtin ? config.credentials.map((c) => c.name) : [config.secretName]);
    headers[sent.header] = sent.value.replace(/\{\{(\w+)\}\}/g, (match, name: string) => (own.has(name) ? vault.get(name) ?? match : match));
  }
  const post = config.check?.body !== undefined;
  if (post) headers["Content-Type"] = "application/json";
  try {
    const res = await canonicalFetch(url, { headers, timeoutMs: 10_000, ...(post ? { method: "POST", body: config.check!.body } : {}) });
    if (!res.ok) return { ok: false, status: res.status, statusText: res.statusText, reason: statusReason(config.name, res.status) };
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
