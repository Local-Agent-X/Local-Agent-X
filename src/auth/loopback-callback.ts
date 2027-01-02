/**
 * The loopback redirect of an OAuth sign-in (RFC 8252 §7.3): listen on a
 * loopback port for the one browser redirect that carries the authorization
 * code, check that it echoes the sign-in's `state`, trade the code for tokens
 * while the browser tab waits, answer the tab, and stop listening. A sign-in
 * that settles (success, failure, timeout or cancel) always closes the server.
 *
 * The OpenAI and xAI sign-ins use it; a new OAuth sign-in imports it rather
 * than writing its own listener. What differs per provider is an option:
 * whether the registered redirect pins the exact port, whether a stray or
 * forged callback ends the sign-in or is answered and ignored, and what the
 * tab is shown. A refusal that carries the sign-in's own `state` (the user
 * pressed Deny) ends it either way: nothing else can come for that state.
 * The only answers this module writes itself are the 404 (other path), 400
 * (unparseable request) and 409 (already finished) ones, none of which
 * carries an error message.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createLogger } from "../logger.js";
import { SignInEndedError, wasReplaced } from "./sign-in-flow.js";

const logger = createLogger("auth-loopback");

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
/** Ignored callbacks are logged at most this often (the rest are counted into the next line). */
const INVALID_LOG_INTERVAL_MS = 60_000;

/** What the browser tab is answered. No `contentType` sends no Content-Type header. */
export interface CallbackResponse {
  status: number;
  body: string;
  contentType?: string;
}

/** Why a callback on the redirect path was refused. One callback can fail more
 *  than one way (an `error` with no code), so each fact is reported. */
export interface InvalidCallback {
  /** The provider's `error` parameter, when it sent one. */
  error: string | null;
  missingCode: boolean;
  stateMismatch: boolean;
  /** It came back to a sign-in that another one has replaced (sign-in-flow.ts). */
  replaced: boolean;
}

export interface LoopbackCallbackOptions<T> {
  /** The loopback address to bind, e.g. `127.0.0.1`. */
  host: string;
  /** The port to bind (see `portFallback`). */
  port: number;
  /** The redirect's path; any other path answers 404. */
  path: string;
  /** The `state` sent to /authorize. A callback must echo it exactly. A
   *  function builds it from the bound port: a hosted page that forwards the
   *  redirect here reads the port from it (integrations/oauth-signin.ts). */
  state: string | ((port: number) => string);
  /** The host written into the redirect URI when the provider registered a
   *  name (`localhost`) rather than the bound address. Defaults to `host`. */
  redirectHost?: string;
  /** true: take an OS-assigned port when `port` is reserved or taken (RFC 8252
   *  allows any loopback port). false: the provider registered this exact
   *  port, so a bind failure fails the sign-in. */
  portFallback: boolean;
  /** A callback carrying `error`, no code, or a wrong state. "reject" ends the
   *  sign-in with that failure; "ignore" answers the tab and keeps waiting
   *  for the real redirect until the timeout, except for an `error` with the
   *  right state, the provider's refusal, which ends it (LoopbackCallbackRefused). */
  onInvalid: "reject" | "ignore";
  /** The tab's answer to a refused callback. */
  invalidResponse: (why: InvalidCallback) => CallbackResponse;
  /** The tab's answer when `exchange` throws. The error can carry the token
   *  endpoint's reply, so a page shows nothing from it that could hold a secret. */
  exchangeFailedResponse: (err: Error) => CallbackResponse;
  /** How long to wait for the redirect. Defaults to five minutes. */
  timeoutMs?: number;
  /** Names the sign-in in errors and logs ("xAI OAuth"). */
  label: string;
  /** The page the tab shows once `exchange` succeeds. */
  successPage: string;
  /** Trades the code for tokens (and stores them). `redirectUri` is the one
   *  /authorize was given, with the port actually bound. `isWaiting` turns false
   *  when the sign-in ends meanwhile (cancelled, replaced, timed out): `result`
   *  has been rejected then, so storing would sign in with nobody told. */
  exchange: (code: string, redirectUri: string, isWaiting: () => boolean) => Promise<T>;
}

export interface LoopbackCallback<T> {
  /** The redirect URI for /authorize, once the server is listening. Rejects
   *  when the port cannot be bound. */
  redirectUri: Promise<string>;
  /** Settles once: the exchange's value, or why the sign-in ended. */
  result: Promise<T>;
  /** Finish with the address the browser was sent back to, pasted by the user:
   *  when the app runs on another machine than the browser, the redirect lands
   *  on the browser's own machine, where nothing listens. Throws what to tell
   *  the user; an address that is not from this sign-in leaves it waiting. */
  paste(address: string): Promise<void>;
  /** Abandon the sign-in: stop listening and reject `result`. No-op once settled. */
  close(): void;
}

/** The provider refused the sign-in: its callback carried `error` (with the right state, or under "reject"). */
export class LoopbackCallbackRefused extends Error {
  /** The provider's `error` parameter, as sent: quote it only after checking it. */
  readonly error: string;
  constructor(label: string, error: string) {
    super(`${label} error: ${error}`);
    this.name = "LoopbackCallbackRefused";
    this.error = error;
  }
}

/** What the user pasted is not what this sign-in ends on: nothing was sent, and the sign-in still waits. */
export class WrongPasteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrongPasteError";
  }
}

/**
 * Every answer closes the browser's connection: one kept alive past a sign-in
 * that ended would carry the next sign-in's redirect on the same port to this
 * listener, which is no longer the one waiting for it.
 */
function send(res: ServerResponse, reply: CallbackResponse): void {
  res.writeHead(reply.status, { Connection: "close", ...(reply.contentType ? { "Content-Type": reply.contentType } : {}) });
  res.end(reply.body);
}

/** Constant-time `state` comparison; a different byte length is a mismatch, not a throw. A sign-in's pasted fallback checks its state with it too. */
export function stateMatches(returned: string | null, expected: string): boolean {
  if (!returned) return false;
  const a = Buffer.from(returned);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Bind the loopback callback, preferring `preferredPort` but falling back to an
// OS-assigned free port on EACCES/EADDRINUSE: on some Windows boxes a fixed port
// lands in a reserved range (Hyper-V/WSL/Docker) and listen() throws EACCES,
// crashing /login. RFC 8252 allows any 127.0.0.1 port, so the dynamic port is fine.
// Once bound, none of this bind's error listeners is left on the server.
export function listenOnFreePort(server: Server, preferredPort: number, host: string): Promise<number> {
  const portOf = (): number => (server.address() as { port: number }).port;
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.removeListener("error", onError);
      if (err.code === "EACCES" || err.code === "EADDRINUSE") {
        logger.warn(`[auth-loopback] callback port ${preferredPort} unavailable (${err.code}) — using an OS-assigned port`);
        server.once("error", reject);
        server.listen(0, host, () => { server.removeListener("error", reject); resolve(portOf()); });
      } else {
        reject(err);
      }
    };
    server.once("error", onError);
    server.listen(preferredPort, host, () => { server.removeListener("error", onError); resolve(portOf()); });
  });
}

function listenOnExactPort(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}

/** What a pasted address of a replaced sign-in is answered. */
export const REPLACED_ADDRESS = "That address isn't from this sign-in: another one was started after it. Finish the newer one, or press Sign in again.";

/** A scheme or a host with a port, an IP address, a host with a path, or a redirect's own parameters. */
const LOOKS_LIKE_ADDRESS = /^[a-z][a-z0-9+.-]*:|^\[|^\d{1,3}(?:\.\d{1,3}){3}|^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/|(?:^|[?&#])(?:code|state|error)=/i;

/** The query of a pasted redirect address, or null when it is no address and may be a code.
 *  A browser can copy the address without its http://, so that is read as one too. */
export function pastedRedirectParams(pasted: string): URLSearchParams | null {
  const address = pasted.trim();
  if (!LOOKS_LIKE_ADDRESS.test(address)) return null;
  const beforeHash = address.split("#", 1)[0] ?? "";
  return new URLSearchParams(beforeHash.slice(beforeHash.indexOf("?") + 1));
}

/** Start listening for the redirect. Never throws: a bind failure rejects both promises. */
export function startLoopbackCallback<T>(opts: LoopbackCallbackOptions<T>): LoopbackCallback<T> {
  let redirectUri = "";
  // Empty until the bind when built from the port; no callback matches it.
  let state = typeof opts.state === "string" ? opts.state : "";
  let settled = false;
  let exchanging = false;
  let resolveResult!: (value: T) => void;
  let rejectResult!: (err: Error) => void;
  let resolveRedirect!: (uri: string) => void;
  let rejectRedirect!: (err: Error) => void;
  const result = new Promise<T>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  const redirectUriReady = new Promise<string>((resolve, reject) => { resolveRedirect = resolve; rejectRedirect = reject; });

  const finish = (outcome: { value: T } | Error): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    if (outcome instanceof Error) {
      // Ended before the bind settled (a close() Node answers by cancelling the
      // pending listen, so the bind never settles): the redirect URI never comes.
      rejectRedirect(outcome);
      rejectResult(outcome);
    } else {
      resolveResult(outcome.value);
    }
  };

  // An ignored callback is logged at most once a minute, with how many came
  // since: the port is in the redirect a remote server's page receives, so that
  // page can send callbacks for as long as the sign-in waits. The minute is on
  // a monotonic clock, so a wall-clock jump neither silences the line nor lets
  // one through early.
  let lastInvalidLog = -Infinity;
  let foldedInvalid = 0;
  const noteInvalid = (why: string, ends: boolean): void => {
    const now = performance.now();
    if (opts.onInvalid === "ignore" && !ends && now - lastInvalidLog < INVALID_LOG_INTERVAL_MS) { foldedInvalid++; return; }
    const more = foldedInvalid > 0 ? ` (${foldedInvalid} more ignored since the last such line)` : "";
    lastInvalidLog = now;
    foldedInvalid = 0;
    const verb = opts.onInvalid === "reject" ? "rejected" : ends ? "ended the sign-in on" : "ignored";
    logger.warn(`[auth-loopback] ${opts.label}: ${verb} a callback (${why})${more}`);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url || "/", `http://${opts.host}`);
    if (url.pathname !== opts.path) { send(res, { status: 404, body: "Not found" }); return; }
    if (settled || exchanging) {
      send(res, { status: 409, contentType: "text/html", body: "<html><body><h2>This sign-in already finished</h2><p>You can close this window.</p></body></html>" });
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const stateMismatch = !stateMatches(url.searchParams.get("state"), state);
    if (error || !code || stateMismatch) {
      // The provider's refusal of this very sign-in ends it in either mode: waiting on would be for nothing.
      const refused = !!error && !stateMismatch;
      noteInvalid(error ? "error" : !code ? "no code" : "state mismatch", refused);
      send(res, opts.invalidResponse({ error, missingCode: !code, stateMismatch, replaced: stateMismatch && wasReplaced(url.searchParams.get("state")) }));
      if (opts.onInvalid === "reject" || refused) {
        finish(error ? new LoopbackCallbackRefused(opts.label, error) : new Error(`${opts.label} callback invalid (code missing or state mismatch)`));
      }
      return;
    }
    exchanging = true;
    try {
      const value = await opts.exchange(code, redirectUri, () => !settled);
      send(res, { status: 200, contentType: "text/html", body: opts.successPage });
      finish({ value });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      send(res, opts.exchangeFailedResponse(err));
      finish(err);
    }
  };

  const paste = async (address: string): Promise<void> => {
    if (settled || exchanging) throw new SignInEndedError("No sign-in is waiting. Press Sign in again.");
    const params = pastedRedirectParams(address);
    const code = params?.get("code");
    if (!code || !stateMatches(params?.get("state") ?? null, state)) {
      if (wasReplaced(params?.get("state"))) throw new WrongPasteError(REPLACED_ADDRESS);
      throw new WrongPasteError("That address isn't from this sign-in. Copy the whole address of the page your browser ended on, or press Sign in again.");
    }
    exchanging = true;
    try {
      finish({ value: await opts.exchange(code, redirectUri, () => !settled) });
    } catch (e) {
      if (e instanceof SignInEndedError) { finish(e); throw e; }
      // The reason can hold the token endpoint's reply: logged by the caller of `result`, not shown.
      finish(e instanceof Error ? e : new Error(String(e)));
      throw new Error("The sign-in was not accepted. Press Sign in again.");
    }
  };

  // A request the handler cannot parse (a path `new URL` rejects, such as `//`)
  // is answered 400 and the sign-in keeps waiting; nothing escapes unhandled.
  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      logger.warn(`[auth-loopback] ${opts.label}: could not handle a callback request (${e instanceof Error ? e.message : String(e)})`);
      if (!res.headersSent) send(res, { status: 400, body: "Bad request" });
    });
  });
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => finish(new Error(`${opts.label} timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser`)), timeoutMs);

  const bound = opts.portFallback
    ? listenOnFreePort(server, opts.port, opts.host)
    : listenOnExactPort(server, opts.port, opts.host);
  bound.then((port) => {
    // The bind's listeners are gone: an error on the live server ends the
    // sign-in, and being handled it never crashes the process.
    server.on("error", (err) => finish(err));
    // Ended while the bind was in flight and the server came up anyway: close
    // it (`redirectUriReady` was already rejected by finish).
    if (settled) { server.close(); return; }
    if (typeof opts.state === "function") state = opts.state(port);
    redirectUri = `http://${opts.redirectHost ?? opts.host}:${port}${opts.path}`;
    logger.info(`[auth-loopback] ${opts.label}: waiting for the callback on ${opts.host}:${port}`);
    resolveRedirect(redirectUri);
  }, (err: Error) => finish(err));

  // A bind failure rejects both; a caller awaits one of them, and the other
  // must not surface as an unhandled rejection.
  redirectUriReady.catch(() => {});
  result.catch(() => {});

  return {
    redirectUri: redirectUriReady,
    result,
    paste,
    close: () => finish(new Error(`${opts.label} was cancelled`)),
  };
}
