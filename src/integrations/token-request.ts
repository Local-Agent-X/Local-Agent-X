/**
 * One POST to an OAuth token server: the client-credentials grant
 * (app-tokens.ts), the refresh-token grant (app-tokens.ts) and the
 * authorization-code grant (oauth-signin.ts) all send a form and read the
 * same answer. Meta's token calls are GETs with the form as the query
 * (meta-sign-in.ts) and answer an error as an object. Through the guarded
 * transport (canonicalFetch), like every other outbound call from this
 * subsystem.
 */
import { canonicalFetch } from "../tools/web-egress.js";

/** What a token server answers. */
export interface TokenAnswer {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  id_token?: unknown;
  error?: unknown;
  error_description?: unknown;
  errors?: unknown;
}

export type TokenResult =
  | { ok: true; accessToken: string; answer: TokenAnswer }
  /** `error` is the server's error code (`invalid_grant`), `said` its words. */
  | { ok: false; status?: number; error: string; said: string };

/**
 * POST `form` to `tokenUrl`, or with `method: "GET"` send it as the query.
 * `basic` sends the client ID and secret as an HTTP Basic header instead of
 * in the form. `approved` names the stored values the form carries, which
 * this exchange is what they are kept for.
 */
export async function postTokenForm(
  tokenUrl: string,
  form: Record<string, string>,
  opts: { basic?: { clientId: string; clientSecret: string }; approved?: string[]; method?: "GET" } = {},
): Promise<TokenResult> {
  let status: number;
  let text: string;
  const query = opts.method === "GET";
  try {
    const url = new URL(tokenUrl);
    if (query) for (const [key, value] of Object.entries(form)) url.searchParams.set(key, value);
    const res = await canonicalFetch(url.toString(), {
      method: query ? "GET" : "POST",
      headers: {
        ...(opts.basic ? { Authorization: `Basic ${Buffer.from(`${opts.basic.clientId}:${opts.basic.clientSecret}`).toString("base64")}` } : {}),
        ...(query ? {} : { "Content-Type": "application/x-www-form-urlencoded" }),
      },
      ...(query ? {} : { body: new URLSearchParams(form).toString() }),
      timeoutMs: 10_000,
      ...(opts.approved?.length ? { approvedSecretValues: opts.approved } : {}),
    });
    status = res.status;
    text = await res.text();
  } catch (error) {
    return { ok: false, error: "unreachable", said: `couldn't reach ${new URL(tokenUrl).host}: ${(error as Error).message}` };
  }
  let answer: TokenAnswer = {};
  try { answer = JSON.parse(text); } catch { /* not JSON: judged by status below */ }
  if (status >= 200 && status < 300 && typeof answer.access_token === "string" && answer.access_token) {
    return { ok: true, accessToken: answer.access_token, answer };
  }
  // Meta answers {error: {message, type, code}}; code 190 is an expired or
  // revoked token, which is what invalid_grant means everywhere else.
  const meta = typeof answer.error === "object" && answer.error ? answer.error as { message?: unknown; type?: unknown; code?: unknown } : null;
  if (meta) {
    const said = typeof meta.message === "string" ? meta.message : "";
    return { ok: false, status, error: meta.code === 190 ? "invalid_grant" : typeof meta.type === "string" ? meta.type : "", said };
  }
  const error = typeof answer.error === "string" ? answer.error : "";
  const said = typeof answer.error_description === "string" ? answer.error_description
    : error || (typeof answer.errors === "string" ? answer.errors : "");
  return { ok: false, status, error, said };
}

/** How long an answer says its access token lasts, in milliseconds. */
export function lifetimeMs(answer: TokenAnswer): number {
  return (typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600) * 1000;
}
