/**
 * One POST to an OAuth token server: the client-credentials grant
 * (app-tokens.ts), the refresh-token grant (app-tokens.ts) and the
 * authorization-code grant (oauth-signin.ts) all send a form and read the
 * same answer. Meta's token calls are GETs with the form as the query
 * (meta-sign-in.ts) and answer an error as an object. Through the guarded
 * transport (canonicalFetch), like every other outbound call from this
 * subsystem.
 */
import { readCappedText } from "../net/capped-body.js";
import { canonicalFetch, type CanonicalFetchOptions } from "../tools/web-egress.js";

/**
 * The most a token answer may be. A token server can be one an arbitrary
 * remote MCP server named, so its answer is never read whole on trust.
 */
const TOKEN_ANSWER_CAP_BYTES = 64 * 1024;

/** What a caller may add to the token request's guarded fetch: where it may be redirected, and a token server on this machine the operator configured. */
export type TokenFetchOptions = Pick<CanonicalFetchOptions, "operatorLocalService" | "maxRedirects" | "beforeCrossOriginRedirect">;

/** What a token server answers. */
export interface TokenAnswer {
  access_token?: unknown;
  token_type?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  /** What Instagram's code exchange lists as granted, in place of `scope`. */
  permissions?: unknown;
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
 * this exchange is what they are kept for. `fetch` narrows or widens where
 * the request may go (TokenFetchOptions).
 */
export async function postTokenForm(
  tokenUrl: string,
  form: Record<string, string>,
  opts: { basic?: { clientId: string; clientSecret: string }; approved?: string[]; method?: "GET"; fetch?: TokenFetchOptions } = {},
): Promise<TokenResult> {
  let res: Awaited<ReturnType<typeof canonicalFetch>>;
  const query = opts.method === "GET";
  try {
    const url = new URL(tokenUrl);
    if (query) for (const [key, value] of Object.entries(form)) url.searchParams.set(key, value);
    res = await canonicalFetch(url.toString(), {
      method: query ? "GET" : "POST",
      headers: {
        ...(opts.basic ? { Authorization: `Basic ${Buffer.from(`${opts.basic.clientId}:${opts.basic.clientSecret}`).toString("base64")}` } : {}),
        ...(query ? {} : { "Content-Type": "application/x-www-form-urlencoded" }),
      },
      ...(query ? {} : { body: new URLSearchParams(form).toString() }),
      timeoutMs: 10_000,
      ...opts.fetch,
      ...(opts.approved?.length ? { approvedSecretValues: opts.approved } : {}),
    });
  } catch (error) {
    return { ok: false, error: "unreachable", said: `couldn't reach ${new URL(tokenUrl).host}: ${(error as Error).message}` };
  }
  const status = res.status;
  let text: string;
  try {
    text = await readCappedText(res.body as unknown as ReadableStream<Uint8Array> | null, TOKEN_ANSWER_CAP_BYTES);
  } catch {
    return { ok: false, status, error: "", said: `the answer from ${new URL(tokenUrl).host} was unreadable or larger than ${TOKEN_ANSWER_CAP_BYTES / 1024} KB` };
  }
  const answer: TokenAnswer = unwrapTokenList(oauthAnswerObject(text));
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

/**
 * Instagram's code exchange is documented to answer
 * `{data: [{access_token, user_id, permissions}]}`, while the answer seen in
 * the field is flat; both are read, as the one token in the list. Any other
 * answer is returned as it is.
 */
function unwrapTokenList(answer: TokenAnswer): TokenAnswer {
  if (answer.access_token !== undefined) return answer;
  const list = (answer as { data?: unknown }).data;
  const only = Array.isArray(list) && list.length === 1 ? list[0] : undefined;
  return only && typeof only === "object" && typeof (only as TokenAnswer).access_token === "string" ? only as TokenAnswer : answer;
}

/**
 * An OAuth server's JSON answer (a token answer, a client registration) as an
 * object. Anything else (not JSON, or JSON `null`, a number, a string, an
 * array) reads as `{}`, judged by its status alone, so no answer makes a
 * caller throw reading a field of it.
 */
export function oauthAnswerObject(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** How long an answer says its access token lasts, in milliseconds. */
export function lifetimeMs(answer: TokenAnswer): number {
  return (typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600) * 1000;
}
