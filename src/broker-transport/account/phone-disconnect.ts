// Ends this desktop's pairings at the account site, and keeps what is known of that.
// The site is the only one that knows, and its answer can be lost, so a pairing asked to
// end is in one of three states, by what the site said and nothing else:
//
//   gone      it confirmed the revoke, said the pairing was already revoked (409), or
//             does not know it (404) and no longer lists it;
//   standing  it answered that it did nothing (NOTHING_DONE);
//   unknown   anything else: no answer, one that cannot be read, a server error, a 502
//             for "revoked, but the broker did not confirm".
//
// A Disconnect ends every pairing in the list it asks the site for. It is done when all
// are gone, refused when nothing was sent that may have ended one, and otherwise
// unconfirmed. A site that takes a request and never answers is no answer: each request
// and the whole press have a limit, and the next press asks anew. A pairing is newer than
// the press only if that list lacks it and one asked for afterwards has it. Unconfirmed is
// kept with the account (storage.ts), written before the first revoke is sent, so an app
// that ends in between does not start up saying "Connected". A press that finishes
// clears it, and so does fresh proof that a phone is linked: another pairing taken on
// (account-manager.ts adopt) or a scan proved to this desktop (signal-auth.ts).

import { ApiError } from "../vendor/index.js";
import type { AgentxosApiClient, PairingEntry, RevokeReason } from "../vendor/index.js";
import type { AccountState } from "./storage.js";

export interface PhoneDisconnectDeps {
  api: Pick<AgentxosApiClient, "listPairings" | "revokePairing">;
  loadState: () => AccountState | null;
  updateState: (patch: Partial<AccountState>) => AccountState | null;
  /** The account has no phone any more: its connection ends. */
  onUnpaired?: () => void;
}

/** How a Disconnect ended: why it did not finish, or null when it did, and then the
 *  pairings made since the press, newest first. */
export interface DisconnectOutcome {
  failed: string | null;
  since: PairingEntry[];
}

/** How long the site has to answer one request, and a whole press to end. */
const REQUEST_LIMIT_MS = 15_000;
const PRESS_LIMIT_MS = 30_000;

/** The answer to `request`, or an error once `ms` have passed without one. */
function answered<T>(request: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(0, "no_answer", "AgentXOS did not answer in time")), ms);
  });
  return Promise.race([request, late]).finally(() => clearTimeout(timer));
}

/** The answers by which the site, or what stands before it, refuses a request unread. */
const NOTHING_DONE = new Set([400, 401, 403, 429]);
const nothingDone = (e: unknown): boolean => e instanceof ApiError && NOTHING_DONE.has(e.status);

/** This desktop's pairings, newest first. The server keeps every pairing a desktop
 *  has made — a new phone adds a row and the old one stays — so "the" pairing is the
 *  newest, and a re-pair is done when a row appears that was not there before. Taking
 *  the FIRST row for this desktop kept a Mac on a July phone after a second phone
 *  paired with it (2026-11-06): the poll never saw a change and the new phone's
 *  "couldn't connect" had no desktop waiting for it at the broker. */
function pairingsOf(pairings: PairingEntry[], deviceId: string): PairingEntry[] {
  return pairings.filter((p) => p.desktopDeviceId === deviceId).sort((a, b) => b.createdAt - a.createdAt);
}

/** What the owner is told when this desktop took on another phone and the old one's
 *  pairing is not known to be gone. */
export const oldPhoneLeft = (why: string): string =>
  `This computer now uses the new phone, but it could not be confirmed that the old phone's pairing was removed (${why}). Disconnect phone, then pair again, to be sure.`;

/** One Disconnect on its way, for the account it was pressed in. */
interface Run {
  deviceId: string;
  endsBy: number;
  /** Every request sent since the press that could end a pairing was refused undone, and
   *  nothing was unconfirmed before it. */
  nothingDone: boolean;
  /** The pairings it is for, once the site has listed them. */
  asked: Set<string> | null;
  /** Pairings known to be newer than the press. */
  newer: Set<string>;
  /** The pairing this desktop last took on since the press, if any. */
  adopted: PairingEntry | null;
  outcome: Promise<DisconnectOutcome>;
}

export class PhoneDisconnect {
  private run: Run | null = null;
  private readonly revokes = new Map<string, Promise<void>>();
  /** The pairings known to be gone. The site never brings one back, so a list that has
   *  one was read before it ended. */
  private readonly gone = new Set<string>();
  /** The pairings a Disconnect asked to end and left unknown. */
  private readonly unknown = new Set<string>();

  constructor(private readonly deps: PhoneDisconnectDeps) {}

  /** This desktop's live pairings at the site, newest first. */
  async pairings(state: AccountState): Promise<PairingEntry[]> {
    const run = this.runOf(state);
    const asked = run?.asked; // the list is asked for after the press had its own
    const rows = pairingsOf(await this.deps.api.listPairings(state.sessionToken), state.deviceId).filter((p) => !this.gone.has(p.pairingId));
    if (run && asked) for (const p of rows) if (!asked.has(p.pairingId)) run.newer.add(p.pairingId);
    return rows;
  }

  private runOf(state: AccountState): Run | null {
    return this.run?.deviceId === state.deviceId ? this.run : null;
  }

  /** A Disconnect is on its way, for as long as the page has a phone to speak of. */
  underWay(state: AccountState): boolean {
    return Boolean(this.runOf(state)) && Boolean(state.pairedPhoneId);
  }

  /** This desktop takes on the pairing `row`. What the account records with it: that a
   *  phone is linked, unless a Disconnect asked to end this very pairing and nobody knows
   *  whether it did. */
  tookOn(state: AccountState, row: PairingEntry): Partial<AccountState> {
    const run = this.runOf(state);
    if (run) run.adopted = row;
    return { disconnectUnconfirmed: this.unknown.has(row.pairingId) || run?.asked?.has(row.pairingId) || undefined };
  }

  /** Disconnect, or join the one already on its way. */
  press(state: AccountState): Promise<DisconnectOutcome> {
    const going = this.runOf(state);
    if (going) return going.outcome;
    const run: Run = {
      deviceId: state.deviceId, endsBy: Date.now() + PRESS_LIMIT_MS, nothingDone: !state.disconnectUnconfirmed,
      asked: null, newer: new Set(), adopted: null, outcome: Promise.resolve({ failed: null, since: [] }),
    };
    this.run = run;
    run.outcome = this.end(run, state).finally(() => {
      if (this.run === run) this.run = null;
    });
    return run.outcome;
  }

  private async end(run: Run, state: AccountState): Promise<DisconnectOutcome> {
    const inTime = <T>(request: Promise<T>): Promise<T> => answered(request, Math.min(REQUEST_LIMIT_MS, Math.max(0, run.endsBy - Date.now())));
    try {
      // Every row: revoking only the first left a newer phone's pairing live, and the next
      // sign-in re-adopted it.
      const rows = await inTime(this.pairings(state));
      run.asked = new Set(rows.map((p) => p.pairingId));
      if (rows.length > 0) this.mark(run, state);
      for (const p of rows) await inTime(this.revoke(state, p, "removed"));
      const kept = this.newPhone(run);
      this.record(run, {
        disconnectUnconfirmed: undefined,
        ...(kept ? {} : { pairedPhoneId: undefined, pinnedPhone: undefined, ...this.withoutSecretOf(state) }),
      });
      if (kept) return { failed: null, since: [kept] };
    } catch (e) {
      return { failed: this.unfinished(run, state, (e as Error).message), since: [] };
    }
    if (this.deps.loadState()?.deviceId === run.deviceId) this.deps.onUnpaired?.();
    // A phone that paired meanwhile, unnoticed here, is live at the site. Best-effort, as
    // at sign-in: the next pairing screen looks again.
    const listed = await inTime(this.pairings(state)).catch(() => []);
    return { failed: null, since: listed.filter((p) => run.newer.has(p.pairingId)) };
  }

  /** Keep on disk, before a revoke is sent, that nobody knows. A scan made before this
   *  press proves nothing after it: its secret goes too. */
  private mark(run: Run, state: AccountState): void {
    try {
      this.record(run, { disconnectUnconfirmed: true, ...this.withoutSecretOf(state) });
    } catch (e) {
      throw new Error(`this computer could not save its account file: ${(e as Error).message}`);
    }
  }

  /** The pairing this desktop took on since the press, if it is newer than it. */
  private newPhone(run: Run): PairingEntry | null {
    return run.adopted && run.newer.has(run.adopted.pairingId) ? run.adopted : null;
  }

  /** Record a run that did not finish, and say what is known of the phone. */
  private unfinished(run: Run, state: AccountState, why: string): string {
    const newPhone = this.newPhone(run);
    const standing = run.nothingDone && this.revokes.size === 0;
    if (!newPhone && !standing) for (const id of run.asked ?? []) this.unknown.add(id);
    try {
      this.record(run, {
        disconnectUnconfirmed: newPhone || standing ? undefined : true,
        ...(standing ? { pairingSecret: this.deps.loadState()?.pairingSecret ?? state.pairingSecret } : {}),
      });
    } catch { /* The mark went to disk before the first revoke, or none was sent. */ }
    if (newPhone) return oldPhoneLeft(why);
    return standing
      ? `The phone was not disconnected (${why}). Try again.`
      : `It could not be confirmed that the phone was disconnected (${why}). Try again.`;
  }

  /** Resolves once the pairing is gone for certain. One already being revoked is that
   *  revoke, and one a Disconnect asked to end is "removed", whoever revokes it. */
  revoke(state: AccountState, row: PairingEntry, reason: RevokeReason): Promise<void> {
    const id = row.pairingId;
    if (this.gone.has(id)) return Promise.resolve();
    const going = this.revokes.get(id);
    if (going) return going;
    const request = this.revokeOne(state, id, this.runOf(state)?.asked?.has(id) ? "removed" : reason).then(() => { this.gone.add(id); });
    const revoke = answered(request, REQUEST_LIMIT_MS)
      .then(() => this.mayHaveEnded(state), (e) => {
        if (!nothingDone(e)) this.mayHaveEnded(state);
        throw e;
      })
      .finally(() => this.revokes.delete(id));
    this.revokes.set(id, revoke);
    return revoke;
  }

  private mayHaveEnded(state: AccountState): void {
    const run = this.runOf(state);
    if (run) run.nothingDone = false;
  }

  private async revokeOne(state: AccountState, id: string, reason: RevokeReason): Promise<void> {
    try {
      await this.deps.api.revokePairing(state.sessionToken, id, reason);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 409 && e.code === "already_revoked") return;
      if (e.status !== 404) throw e;
      const listed = await this.deps.api.listPairings(state.sessionToken).catch(() => null);
      if (!listed || listed.some((p) => p.pairingId === id)) throw e;
    }
  }

  /** The secret of the QR shown before the press goes; one shown since stays, since a
   *  phone may be scanning it. */
  private withoutSecretOf(state: AccountState): Partial<AccountState> {
    return this.deps.loadState()?.pairingSecret === state.pairingSecret ? { pairingSecret: undefined } : {};
  }

  /** Write to the account the run was pressed in: signed out since, there is none. */
  private record(run: Run, patch: Partial<AccountState>): void {
    if (this.deps.loadState()?.deviceId === run.deviceId) this.deps.updateState(patch);
  }
}
