// An app on this computer asking to use this machine's agent (the owner's
// answer to Q5, 2026-12-01). Loopback only: the app posts its name to
// `/connect` on this computer's listener and gets a request id and a claim
// secret back; the owner sees one card, in Settings and pinned in the inbox,
// that says plainly what approving means; the app polls `/connect/claim` with
// both until it hears the answer. Approve makes the app a `local-app` peer
// with a token of its own (peer-auth.ts issuePeerToken), made at the claim
// that finds it approved and handed out in that one answer, so a token
// exists in the clear only once, and only to the program that asked: the
// claim secret is returned to the requester alone and kept here as its hash.
// The app is then listed and revocable beside the machines, with the same
// tools, limits and audit.
//
// An app may ask for less: with `"access": "watch"` it asks only to see what
// the agents are doing (the served tool `watch`), and the card says that
// instead. What it asked for is kept with the request and is what its token
// gets: the owner's Approve names the request alone and cannot change it, and
// the card always says the access the token will have.
//
// Kept from being spammed: one waiting request per name, at most
// MAX_PENDING_APP_REQUESTS waiting at once and MAX_APP_REQUESTS_PER_HOUR
// taken an hour, each lapsing after APP_REQUEST_TTL_MS, its inbox card with
// it, when it lapses (`whenLapsed` is told too: Settings redraws). Held in
// memory: a restart drops every request, and the app asks again.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isPeerAccess, isPeerName, type ServeAccess } from "./config.js";
import { LapseTimer } from "./lapse-timer.js";
import type { EnrollmentAnswer } from "./serve-enrollment.js";

/**
 * How the owner hears that an app asked and that its request is settled: the
 * card pinned in the inbox (inbox/producers.ts inboxServeAppRequest), wired
 * at boot by src/server/lifecycle.ts, so no file of the serving side imports
 * the inbox, where cards are answered (peer-cards.test.ts).
 */
export interface AppRequestNotice {
  asked(r: { requestId: string; title: string; card: string }): void;
  settled(requestId: string): void;
}
const UNTOLD: AppRequestNotice = { asked: () => undefined, settled: () => undefined };

/** How long a request waits for the owner, and how long an approved one waits for the app's claim. */
export const APP_REQUEST_TTL_MS = 10 * 60_000;
/** Requests waiting at once, from every app. */
export const MAX_PENDING_APP_REQUESTS = 3;
/** Requests taken in an hour, from every app; past it a new one is refused until the hour moves on. */
export const MAX_APP_REQUESTS_PER_HOUR = 10;
const HOUR_MS = 60 * 60_000;

/** The warning every approval of an app carries: what the agent sends the app is out of Agent X's hands. */
export const LEAVES_PROTECTIONS =
  "What your agent sends it leaves Agent X's protections: Agent X cannot see or control what that app does with it.";

/** The last lines of every app's card: how its key travels, and whom to approve. */
const KEY_AND_TRUST = [
  "Its key travels over this computer's plain loopback connection, so a program that takes serving's port while Local Agent X is not running would receive it.",
  "Approve only an app you started yourself and trust. You can remove it at any time in Settings.",
];

/** The card of an app that asks only to watch. */
function watchAppCard(name: string): string {
  return [
    `${name} on this computer wants to watch what your agents are doing. It cannot ask your agent to do anything.`,
    "If you approve, it sees each running agent's kind of work, a short name for what it is working on, when it starts, finishes or fails, and when a step is blocked or you decline one.",
    "Those names, such as a chat's title, can hold private content, and what Agent X sends it leaves Agent X's protections: Agent X cannot see or control what that app does with it.",
    ...KEY_AND_TRUST,
  ].join("\n\n");
}

/** The card the owner approves an app under, in Settings and in the inbox. `name` is what the app calls itself, `access` what it asked for. */
export function localAppCard(name: string, access?: ServeAccess): string {
  if (access === "watch") return watchAppCard(name);
  return [
    `${name} on this computer wants to use your agent. ${LEAVES_PROTECTIONS}`,
    "If you approve, it can ask your agent to do things with your powers, under your usual approval settings, and it reads every reply, including private content such as your mail or files; Agent X's private mark does not travel with what it sends.",
    ...KEY_AND_TRUST,
  ].join("\n\n");
}

/** The inbox title. It says the name is the app's own: anything on this computer can claim any name. */
function requestTitle(name: string, access?: ServeAccess): string {
  return `An app on this computer calling itself "${name}" wants to ${access === "watch" ? "watch what your agents are doing" : "use your agent"}`;
}

type RequestState = "waiting" | "approved" | "denied";

interface AppRequest {
  id: string;
  name: string;
  /** What it asked for; absent, to ask the agent. Set once, when it asks. */
  readonly access?: ServeAccess;
  claimHash: Buffer;
  requestedAt: number;
  expiresAt: number;
  state: RequestState;
  approvedName?: string;
}

/** A waiting request as Settings shows it. Never the claim secret. */
export interface AppRequestView { id: string; name: string; access?: ServeAccess; requestedAt: number; expiresAt: number; card: string }

const NOT_FOUND: EnrollmentAnswer = { status: 404, body: { error: "Not found" } };
const hashOf = (secret: string): Buffer => createHash("sha256").update(secret, "utf-8").digest();

export class LocalAppRequests {
  private readonly requests = new Map<string, AppRequest>();
  private taken: number[] = [];
  private lapsed: () => void = () => undefined;
  private readonly lapses: LapseTimer;

  constructor(private readonly now: () => number = Date.now, private notice: AppRequestNotice = UNTOLD) {
    this.lapses = new LapseTimer(now, () => { this.expire(); return this.nextDeadline(); });
  }

  /** How the owner is told from now on (boot: the inbox card). */
  tellOwnerBy(notice: AppRequestNotice): void {
    this.notice = notice;
  }

  /** Who is told when a request lapses (boot: every open Settings tab). */
  whenLapsed(tell: () => void): void {
    this.lapsed = tell;
  }

  /** The names the owner approved whose app has not claimed its token yet: taken, though no peer row holds them yet. */
  approvedNames(): string[] {
    this.expire();
    return [...this.requests.values()].flatMap((r) => (r.state === "approved" && r.approvedName ? [r.approvedName] : []));
  }

  /** An app's request: a request id and claim secret, or why it is refused. */
  request(body: unknown): EnrollmentAnswer {
    this.expire();
    const { name, access } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    if (!isPeerName(name)) return { status: 400, body: { error: "name is required: one line of at most 80 printable characters" } };
    if (!isPeerAccess("local-app", access)) return { status: 400, body: { error: 'access, when given, is "watch"' } };
    const open = [...this.requests.values()];
    if (open.some((r) => r.name === name)) return { status: 409, body: { error: "A request from an app of this name is already waiting for the owner" } };
    const now = this.now();
    this.taken = this.taken.filter((t) => now - t < HOUR_MS);
    if (open.length >= MAX_PENDING_APP_REQUESTS || this.taken.length >= MAX_APP_REQUESTS_PER_HOUR) {
      return { status: 429, body: { error: "Too many requests are waiting for the owner; try again later" } };
    }
    this.taken.push(now);
    const id = randomBytes(18).toString("base64url");
    const claim = randomBytes(32).toString("base64url");
    const expiresAt = now + APP_REQUEST_TTL_MS;
    this.requests.set(id, { id, name, ...(access ? { access } : {}), claimHash: hashOf(claim), requestedAt: now, expiresAt, state: "waiting" });
    this.changed();
    this.notice.asked({ requestId: id, title: requestTitle(name, access), card: localAppCard(name, access) });
    return { status: 200, body: { request: id, claim, expiresAt: new Date(expiresAt).toISOString() } };
  }

  /**
   * The app polling for the owner's answer: waiting, denied, or approved with
   * its token, once, for the access it asked for. `issue` gives null when the approved name is taken by
   * now, and the app hears "denied".
   */
  claim(body: unknown, issue: (name: string, access: ServeAccess | undefined) => string | null): EnrollmentAnswer {
    this.expire();
    const m = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const r = typeof m.request === "string" ? this.requests.get(m.request) : undefined;
    if (!r || typeof m.claim !== "string") return NOT_FOUND;
    const presented = hashOf(m.claim);
    if (!timingSafeEqual(presented, r.claimHash)) return NOT_FOUND;
    if (r.state === "waiting") return { status: 200, body: { status: "waiting" } };
    this.requests.delete(r.id);
    this.changed();
    const token = r.state === "approved" ? issue(r.approvedName as string, r.access) : null;
    return token ? { status: 200, body: { status: "approved", token } } : { status: 200, body: { status: "denied" } };
  }

  /** The owner's Approve, under the name they confirmed. The app's next claim gets its token. */
  approve(id: string, name: string): "approved" | "unknown" | "bad-name" {
    this.expire();
    const r = this.requests.get(id);
    if (!r || r.state !== "waiting") return "unknown";
    if (!isPeerName(name)) return "bad-name";
    r.state = "approved";
    r.approvedName = name;
    r.expiresAt = this.now() + APP_REQUEST_TTL_MS;
    this.notice.settled(id);
    this.changed();
    return "approved";
  }

  /** The owner's Decline: the app's next claim hears it. */
  deny(id: string): boolean {
    this.expire();
    const r = this.requests.get(id);
    if (!r || r.state !== "waiting") return false;
    r.state = "denied";
    this.notice.settled(id);
    return true;
  }

  /** Requests waiting for the owner, oldest first. */
  waiting(): AppRequestView[] {
    this.expire();
    return [...this.requests.values()].filter((r) => r.state === "waiting")
      .map((r) => ({ id: r.id, name: r.name, ...(r.access ? { access: r.access } : {}), requestedAt: r.requestedAt, expiresAt: r.expiresAt, card: localAppCard(r.name, r.access) }));
  }

  /** Drops every request, its card with it (serving turned off). */
  clear(): void {
    for (const id of this.requests.keys()) this.notice.settled(id);
    this.requests.clear();
    this.changed();
  }

  private nextDeadline(): number | null {
    const deadlines = [...this.requests.values()].map((r) => r.expiresAt);
    return deadlines.length ? Math.min(...deadlines) : null;
  }

  /** Sets the lapse wake for what is held now. */
  private changed(): void {
    this.lapses.set(this.nextDeadline());
  }

  /** Drops what ran out, its card with it, and tells whoever listens when anything did. */
  private expire(): void {
    const now = this.now();
    let lapsed = false;
    for (const r of [...this.requests.values()]) {
      if (now < r.expiresAt) continue;
      this.requests.delete(r.id);
      lapsed = true;
      if (r.state === "waiting") this.notice.settled(r.id);
    }
    if (lapsed) this.lapsed();
  }
}

let shared: LocalAppRequests | null = null;

/** This process's app requests, which this computer's listener and the Settings routes share. */
export function localAppRequests(): LocalAppRequests {
  shared ??= new LocalAppRequests();
  return shared;
}
