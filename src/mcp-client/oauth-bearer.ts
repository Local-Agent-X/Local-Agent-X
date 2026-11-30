/**
 * The bearer token a remote MCP server's transport sends, from the sign-in
 * the user made in Settings (oauth-tokens.ts). It only reads and renews that
 * sign-in; it never starts one (only the user does, from Settings).
 *
 * - The access token goes only on this server's own requests (the transport
 *   refuses any redirect off its origin, and canonicalFetch drops credential
 *   headers on one anyway). It is renewed shortly before it expires: a minute
 *   early, or a quarter of its lifetime for a token that lasts less than four.
 * - A 401 gets one refresh, shared by every request that saw it and by every
 *   connection to the same address (one renewal in flight per server URL, so
 *   a rotating refresh token is never spent twice); a request already sent
 *   with an older token just retries with the new one. Each request is
 *   retried at most once.
 * - A refresh the authorization server refuses (the grant is gone) drops the
 *   tokens and leaves the server needing sign-in, unless another renewal
 *   saved a newer refresh token meanwhile. One that could not get an answer,
 *   and a renewed token the server refuses at once, are not tried again until
 *   a backoff (30 s doubling to 10 min) passes; after three renewed tokens in
 *   a row are refused at once, the address needs a sign-in (see below). A
 *   token is taken to last at least MIN_TOKEN_LIFETIME_S (oauth-client.ts),
 *   so one issued dead is refused by the server and counts against its
 *   renewal like any other.
 * - The server decides when it answers 401, so renewals are also bounded per
 *   server URL over time, shared by every connection to it: a 401 for the
 *   token renewed last, less than MIN_TOKEN_LIFETIME_S ago, is a renewed token
 *   refused at once even when the server took it in between, and a 401 may
 *   ask for at most MAX_RENEWALS_PER_WINDOW renewals in RENEWAL_WINDOW_MS.
 * - Past that cap, or after three renewed tokens in a row are refused at
 *   once, the address needs a sign-in, and that sticks: no renewal of any
 *   kind is sent to it, from any connection, and no answer from the server,
 *   a 2xx included, lifts it; only a new sign-in or a sign-out does
 *   (forgetMcpRenewals), or a restart. Its line is written once, when it
 *   starts. So neither a server that refuses every token, nor one that takes
 *   each new token once and then refuses it (answering 2xx in between), nor
 *   a token endpoint that keeps failing or issues dead tokens, can make this
 *   client loop or write a line per refusal. A renewal that strict web access
 *   refuses is not sent, and says which host to allow.
 * - Every interval here (the renewal bounds, the backoff, the one-minute hold
 *   below) is measured on a monotonic clock (performance.now()), so a
 *   wall-clock jump neither stretches nor ends one early; only a token's
 *   expiry, which the authorization server states in wall-clock time, reads
 *   the wall clock.
 * - A renewal keeps what it got only while the sign-in it renewed still
 *   stands: a sign-out, a removed server or a new sign-in meanwhile wins.
 * - A 401 reads as "needs sign-in" only when a sign-in could answer it (never
 *   for an entry set to `auth.type: "none"`): the
 *   entry is set up for OAuth, a sign-in is kept, the challenge names its
 *   resource metadata, or the entry sends no credentials of its own. A server
 *   reached with a static key that answers 401 keeps saying "check its
 *   credentials". While a server needs sign-in its tool calls are answered
 *   here, and once a minute one goes through to check again; a 2xx answer
 *   ends it, unless it sticks (above).
 * - A configured client id that no longer matches the sign-in's drops it.
 */
import { createLogger } from "../logger.js";
import { redactCredentials } from "../security/secrets/index.js";
import { requestMcpTokenRefresh } from "./oauth-client.js";
import { type McpAuthChallenge, mcpOAuthReach } from "./oauth-discovery.js";
import {
  configuredMcpClientSecret, dropMcpOAuth, dropMcpOAuthTokens, loadMcpOAuth, mcpOAuthVault, type McpOAuthRecord, type McpOAuthSignIn, type McpOAuthVault,
  saveMcpOAuth,
} from "./oauth-tokens.js";
import type { MCPRemoteServerConfig } from "./types.js";

const logger = createLogger("mcp-client");

/** An access token this close to expiring is renewed before it is sent... */
const REFRESH_EARLY_MS = 60_000;
/** ...but never earlier than this share of its lifetime before, so a short-lived token is not renewed before every request. */
const REFRESH_EARLY_SHARE = 0.25;
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 10 * 60_000;
/** Renewed tokens the server refuses at once, in a row, before the address needs a sign-in that sticks. */
const MAX_REFUSED_RENEWALS = 3;
/** While a server needs sign-in, its tool calls are answered without contacting it for this long; then one goes through. */
const SIGN_IN_RECHECK_MS = 60_000;
/** A 401 for a token renewed less than this long ago is a renewed token refused at once: the least lifetime a token is taken to have (MIN_TOKEN_LIFETIME_S in oauth-client.ts). */
const RENEWED_RECENTLY_MS = 30_000;
/**
 * The most renewals a 401 may ask for per server URL in any RENEWAL_WINDOW_MS;
 * past that, the address needs a sign-in that sticks. A renewal before expiry
 * is not counted: its pace is the token's own lifetime, which the
 * authorization server sets.
 */
const MAX_RENEWALS_PER_WINDOW = 6;
const RENEWAL_WINDOW_MS = 10 * 60_000;

/** The renewal in flight per server URL, shared by every connection to it (the Test button's, another entry with the same address). */
const renewals = new Map<string, Promise<boolean>>();
/** Per server URL, the access token the last renewal gave that the server has not yet taken. */
const unproven = new Map<string, string>();
/**
 * Per server URL, shared by every connection to it, by `clock`: the token the
 * last renewal gave and when (the token cleared once a 401 counted it), when
 * each renewal a 401 asked for was made within RENEWAL_WINDOW_MS, and whether
 * the address needs a sign-in that sticks (`stuck`, see the header).
 */
interface RenewalLedger { token: string; at: number; asked: number[]; stuck: boolean }
const ledger = new Map<string, RenewalLedger>();
let clock: () => number = () => performance.now();

/** Test seam: the monotonic clock every interval here is measured on (not a token's expiry). Pass null for performance.now(). */
export function setMcpRenewalClock(next: (() => number) | null): void {
  clock = next ?? (() => performance.now());
}

/** A new sign-in to `url`, or a sign-out (oauth-login.ts): what its earlier renewals counted no longer applies, and a sign-in that stuck is lifted. */
export function forgetMcpRenewals(url: string): void {
  ledger.delete(url);
  unproven.delete(url);
}

function ledgerOf(url: string): RenewalLedger {
  let entry = ledger.get(url);
  if (!entry) ledger.set(url, entry = { token: "", at: clock(), asked: [], stuck: false });
  return entry;
}

/** How many renewals a 401 asked for at `url` within the window. */
function askedInWindow(url: string): number {
  const entry = ledger.get(url);
  if (!entry) return 0;
  entry.asked = entry.asked.filter(t => clock() - t < RENEWAL_WINDOW_MS);
  return entry.asked.length;
}

/** Notes a renewal of `url` that gave `token`; `asked`: a 401 asked for it. */
function noteRenewal(url: string, token: string, asked: boolean): void {
  askedInWindow(url);
  const entry = ledgerOf(url);
  entry.token = token;
  entry.at = clock();
  if (asked) entry.asked.push(entry.at);
}

/** Whether `url` needs a sign-in that only forgetMcpRenewals lifts. */
function isStuck(url: string): boolean {
  return ledger.get(url)?.stuck ?? false;
}

/** Makes `url` need a sign-in that sticks; true only the first time until forgetMcpRenewals, so its line is written once. */
function stick(url: string): boolean {
  const entry = ledgerOf(url);
  if (entry.stuck) return false;
  entry.stuck = true;
  return true;
}

/** Whether `token` is the one `url`'s last renewal gave, less than RENEWED_RECENTLY_MS ago; true once per renewal, as `unproven` is. */
function takeRenewedRecently(url: string, token: string): boolean {
  const last = ledger.get(url);
  if (!last || !last.token || last.token !== token || clock() - last.at >= RENEWED_RECENTLY_MS) return false;
  last.token = "";
  return true;
}

export interface McpBearerAuthOptions {
  serverName: string;
  config: Pick<MCPRemoteServerConfig, "url" | "origin" | "auth" | "headers">;
  /** Test seams. */
  vault?: () => McpOAuthVault | null;
  now?: () => number;
}

export class McpBearerAuth {
  /** Renewals in a row that gave no token the server took, for the backoff. */
  private failures = 0;
  /** When the backoff ends, by `clock`. */
  private retryAt = -Infinity;
  /** Renewed tokens in a row the server refused at once. */
  private refusedRenewals = 0;
  /** When the server was last found to need a sign-in, by `clock`; null when it does not. */
  private signInNeededAt: number | null = null;
  /** Why renewal waits, when it is the user's to fix (hold()). */
  private notice: string | null = null;
  private readonly vault: () => McpOAuthVault | null;
  /** The wall clock a token's expiry is read by; every interval is on the monotonic `clock`. */
  private readonly now: () => number;

  constructor(private readonly opts: McpBearerAuthOptions) {
    this.vault = opts.vault ?? mcpOAuthVault;
    this.now = opts.now ?? Date.now;
  }

  /** True once a request was refused for want of a sign-in this client cannot renew: the user must sign in. */
  get needsSignIn(): boolean { return this.signInNeededAt !== null || isStuck(this.url); }

  /** True while the server needs sign-in and its requests are answered without contacting it (SIGN_IN_RECHECK_MS). */
  get holdingRequests(): boolean { return this.signInNeededAt !== null && clock() - this.signInNeededAt < SIGN_IN_RECHECK_MS; }

  /** True while a renewal that failed waits out its backoff. */
  get renewalPaused(): boolean { return clock() < this.retryAt; }

  /** While renewal waits because of a setting the user can change (strict web access): what to change, in their words. */
  get renewalNotice(): string | null { return this.renewalPaused ? this.notice : null; }

  private get url(): string { return this.opts.config.url; }

  /** The sign-in, or null; one made through a client other than the configured one is dropped first. */
  private load(): McpOAuthSignIn | null {
    const vault = this.vault();
    const signIn = loadMcpOAuth(vault, this.url);
    const configured = this.opts.config.auth?.clientId;
    if (signIn && configured && signIn.record.clientId !== configured) {
      dropMcpOAuth(vault, this.url);
      logger.info(`[mcp:${this.opts.serverName}] Its configured client changed; the old sign-in was dropped`);
      return null;
    }
    return signIn;
  }

  private configuredClientSecret(): string | undefined {
    return configuredMcpClientSecret(this.vault(), this.opts.config.auth?.clientSecretRef);
  }

  /** Every value of the sign-in a transport masks out of what it logs, reports or relays. */
  secretValues(): string[] {
    const s = this.load();
    return [s?.access, s?.refresh, s?.clientSecret, this.configuredClientSecret()].filter((v): v is string => !!v);
  }

  /** How long before expiry a token is renewed: REFRESH_EARLY_MS, or a share of a shorter lifetime. */
  private earlyMargin(record: McpOAuthRecord): number {
    const lifetime = record.expiresAt !== null && record.issuedAt !== undefined ? record.expiresAt - record.issuedAt : null;
    return lifetime !== null && lifetime > 0 ? Math.min(REFRESH_EARLY_MS, lifetime * REFRESH_EARLY_SHARE) : REFRESH_EARLY_MS;
  }

  /** The token to send now, renewed first when it is about to expire; null when there is no sign-in to send. */
  async bearer(): Promise<string | null> {
    const s = this.load();
    if (!s || (!s.access && !s.refresh)) return null;
    const live = (x: McpOAuthSignIn | null, margin: number): string | null =>
      x?.access && (x.record.expiresAt === null || x.record.expiresAt - this.now() > margin) ? x.access : null;
    const fresh = live(s, this.earlyMargin(s.record));
    if (fresh) return fresh;
    await this.refresh();
    // Renewed, or not renewed yet but still valid for now.
    return live(this.load(), 0);
  }

  /**
   * The server answered a request sent with `sent`, not with a 401: a renewed
   * token it took ends the backoff, and a server that answers no longer
   * needs a sign-in, unless that sticks (the header).
   */
  answered(sent: string | null): void {
    if (sent !== null && unproven.get(this.url) === sent) {
      unproven.delete(this.url);
      this.failures = 0;
      this.refusedRenewals = 0;
    }
    if (!isStuck(this.url)) this.signInNeededAt = null;
  }

  /**
   * A request sent with `sent` was answered 401 (with `challenge`, if it
   * carried a Bearer one). True: a newer token is ready, send it once more.
   * False: there is none, and `needsSignIn` says whether the user must sign in.
   * `mayRenew` false (a request already retried once): nothing is renewed for it.
   */
  async unauthorized(sent: string | null, challenge: McpAuthChallenge | null, mayRenew = true): Promise<boolean> {
    const s = this.load();
    if (s?.access && sent !== s.access) return true;
    // Already past what a renewal can fix: noted again, so the hold starts over.
    if (this.signInNeededAt !== null || isStuck(this.url)) { this.signInNeededAt = clock(); return false; }
    // A renewed token refused at once: one the server never took, or one renewed so recently that taking it once proves nothing. Counted once.
    const neverTaken = sent !== null && unproven.get(this.url) === sent;
    if (sent !== null && (takeRenewedRecently(this.url, sent) || neverTaken)) {
      unproven.delete(this.url);
      this.refusedRenewals++;
      if (this.refusedRenewals >= MAX_REFUSED_RENEWALS) {
        this.signInNeededAt = clock();
        if (stick(this.url)) logger.warn(`[mcp:${this.opts.serverName}] It refused ${this.refusedRenewals} renewed tokens in a row; the user must sign in again in Settings`);
      } else {
        this.pause("the server refused the token just renewed");
      }
      return false;
    }
    if (!s?.refresh) {
      if (this.signInCanAnswer(s, challenge)) this.signInNeededAt = clock();
      return false;
    }
    return mayRenew && this.refresh(true);
  }

  /** Whether a 401 with `challenge` is one a sign-in by the user could answer (see the header). */
  private signInCanAnswer(s: McpOAuthSignIn | null, challenge: McpAuthChallenge | null): boolean {
    const { auth, headers } = this.opts.config;
    // An entry set to no sign-in keeps its 401 as the server said it.
    if (auth?.type === "none") return false;
    if (s || auth?.type === "oauth" || challenge?.resourceMetadata) return true;
    return !!challenge && Object.keys(headers ?? {}).length === 0;
  }

  /**
   * One renewal at a time per server URL: every caller, on any connection to
   * it, waits on the same one. `asked`: a 401 asked for it (bounded per window).
   */
  private refresh(asked = false): Promise<boolean> {
    let running = renewals.get(this.url);
    if (!running) {
      running = this.renew(asked).finally(() => renewals.delete(this.url));
      renewals.set(this.url, running);
    }
    return running;
  }

  /**
   * One renewal. Anything it throws (an answer no check foresaw, a vault that
   * would not save) backs off like a renewal that got no answer, so no failure
   * can make every request send another refresh.
   */
  private async renew(asked: boolean): Promise<boolean> {
    try {
      return await this.renewOnce(asked);
    } catch {
      this.pause("the renewal failed");
      return false;
    }
  }

  private async renewOnce(asked: boolean): Promise<boolean> {
    if (this.renewalPaused) return false;
    const vault = this.vault();
    const s = this.load();
    if (!vault || !s?.refresh || isStuck(this.url)) { this.signInNeededAt = clock(); return false; }
    if (asked && askedInWindow(this.url) >= MAX_RENEWALS_PER_WINDOW) {
      this.signInNeededAt = clock();
      if (stick(this.url)) {
        logger.warn(`[mcp:${this.opts.serverName}] Its 401s asked for ${MAX_RENEWALS_PER_WINDOW} renewals within ${RENEWAL_WINDOW_MS / 60_000} minutes; no more are sent, and the user must sign in again in Settings`);
      }
      return false;
    }
    const sent = s.refresh;
    const result = await requestMcpTokenRefresh(s, s.clientSecret ?? this.configuredClientSecret(), mcpOAuthReach(this.opts.config), this.now);
    if (result.ok) {
      // Signed out, removed or signed in again while this renewal was out: what stands now wins, and nothing of this one is kept.
      const current = loadMcpOAuth(vault, this.url);
      if (current?.refresh !== sent) return !!current?.access;
      saveMcpOAuth(vault, { ...s.record, expiresAt: result.expiresAt, issuedAt: result.issuedAt }, {
        access: result.access, refresh: result.refresh ?? s.refresh, clientSecret: s.record.registered ? s.clientSecret : undefined,
      });
      unproven.set(this.url, result.access);
      noteRenewal(this.url, result.access, asked);
      this.retryAt = -Infinity;
      this.notice = null;
      this.signInNeededAt = null;
      return true;
    }
    const reason = this.mask(result.reason, s);
    if (result.notice) { this.hold(result.notice, reason); return false; }
    if (!result.final) { this.pause(reason); return false; }
    // Another renewal rotated the refresh token meanwhile: its sign-in stands, and its token is the one to send.
    const now = loadMcpOAuth(vault, this.url);
    if (now?.refresh && now.refresh !== sent) return true;
    dropMcpOAuthTokens(vault, this.url);
    this.signInNeededAt = clock();
    logger.warn(`[mcp:${this.opts.serverName}] Its sign-in could not be renewed (${reason}); the user must sign in again in Settings`);
    return false;
  }

  /**
   * A renewal this machine's own settings refused before anything was sent
   * (strict web access): `notice` tells the user what to allow, and it is
   * tried again after BACKOFF_MIN_MS, with no backoff to grow, since nothing
   * reached the network.
   */
  private hold(notice: string, reason: string): void {
    if (this.notice !== notice) logger.warn(`[mcp:${this.opts.serverName}] Its sign-in could not be renewed (${reason})`);
    this.notice = notice;
    this.retryAt = clock() + BACKOFF_MIN_MS;
  }

  /** A renewal that gave no token the server took: not tried again until the backoff passes. */
  private pause(reason: string): void {
    this.notice = null;
    this.failures++;
    const wait = Math.min(BACKOFF_MIN_MS * 2 ** (this.failures - 1), BACKOFF_MAX_MS);
    this.retryAt = clock() + wait;
    logger.warn(`[mcp:${this.opts.serverName}] Its sign-in could not be renewed (${reason}); not tried again for ${Math.round(wait / 1000)}s`);
  }

  private mask(text: string, s: McpOAuthSignIn): string {
    let out = text;
    for (const value of [s.access, s.refresh, s.clientSecret, this.configuredClientSecret()]) if (value) out = out.split(value).join("••••");
    return redactCredentials(out);
  }
}
