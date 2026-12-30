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
// A Disconnect ends every pairing listed when it was pressed. It is done when all are
// gone, refused when the first is standing, and otherwise unconfirmed. Unconfirmed is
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
}

/** The answers by which the site, or what stands before it, refuses a request unread. */
const NOTHING_DONE = new Set([400, 401, 403, 429]);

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
  `This computer now uses the new phone, but the old phone's pairing could not be removed (${why}). Disconnect phone, then pair again, to remove it.`;

/** One Disconnect on its way, for the account it was pressed in. */
interface Run {
  deviceId: string;
  /** Nothing was unconfirmed when it was pressed. */
  first: boolean;
  asked: Set<string>;
  /** The pairing this desktop took on since the press, if any. */
  adopted: PairingEntry | null;
  /** Why it did not finish, or null when it did. */
  outcome: Promise<string | null>;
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
    const listed = await this.deps.api.listPairings(state.sessionToken);
    return pairingsOf(listed, state.deviceId).filter((p) => !this.gone.has(p.pairingId));
  }

  /** Whether the last Disconnect may or may not have ended the pairing. One on its way
   *  is not that yet. */
  unconfirmed(state: AccountState): boolean {
    return Boolean(state.disconnectUnconfirmed) && !(this.run?.first && this.run.deviceId === state.deviceId);
  }

  /** This desktop takes on the pairing `row`: a run on its way must leave it. What the
   *  account records with it: that a phone is linked, unless a Disconnect asked to end this
   *  very pairing and nobody knows whether it did. */
  tookOn(state: AccountState, row: PairingEntry): Partial<AccountState> {
    if (this.run?.deviceId === state.deviceId) this.run.adopted = row;
    return this.unknown.has(row.pairingId) ? {} : { disconnectUnconfirmed: undefined };
  }

  /** Disconnect, or join the one already on its way. */
  press(state: AccountState): Promise<string | null> {
    if (this.run?.deviceId === state.deviceId) return this.run.outcome;
    const run: Run = { deviceId: state.deviceId, first: !state.disconnectUnconfirmed, asked: new Set(), adopted: null, outcome: Promise.resolve(null) };
    this.run = run;
    run.outcome = this.end(run, state).finally(() => {
      if (this.run === run) this.run = null;
    });
    return run.outcome;
  }

  private async end(run: Run, state: AccountState): Promise<string | null> {
    let nothingDone = run.first;
    try {
      const listed = await this.pairings(state);
      // Every row: revoking only the first left a newer phone's pairing live, and the next
      // sign-in re-adopted it. Not one of another phone, taken on since the press.
      const rows = listed.filter((p) => p.pairingId !== run.adopted?.pairingId || p.phoneDeviceId === state.pairedPhoneId);
      for (const p of rows) run.asked.add(p.pairingId);
      // A scan made before this press proves nothing after it: its secret goes too.
      if (rows.length > 0) this.record(run, { disconnectUnconfirmed: true, ...this.withoutSecretOf(state) });
      for (const p of rows) {
        try {
          await this.revoke(state, p, "removed");
        } catch (e) {
          if (!(e instanceof ApiError && NOTHING_DONE.has(e.status))) nothingDone = false;
          throw e;
        }
        nothingDone = false; // until every row is gone, and the record here with them
      }
      this.record(run, {
        disconnectUnconfirmed: undefined,
        ...(tookOnAnother(run) ? {} : { pairedPhoneId: undefined, pinnedPhone: undefined, ...this.withoutSecretOf(state) }),
      });
      return null;
    } catch (e) {
      return this.unfinished(run, state, nothingDone, (e as Error).message);
    }
  }

  /** Record a run that did not finish, and say what is known of the phone. */
  private unfinished(run: Run, state: AccountState, nothingDone: boolean, why: string): string {
    if (tookOnAnother(run)) {
      this.record(run, { disconnectUnconfirmed: undefined });
      return oldPhoneLeft(why);
    }
    if (!nothingDone) {
      for (const id of run.asked) this.unknown.add(id);
      this.record(run, { disconnectUnconfirmed: true });
      return `It could not be confirmed that the phone was disconnected (${why}). Try again.`;
    }
    this.record(run, { disconnectUnconfirmed: undefined, pairingSecret: this.deps.loadState()?.pairingSecret ?? state.pairingSecret });
    return `The phone was not disconnected (${why}). Try again.`;
  }

  /** Resolves once the pairing is gone for certain. One already being revoked is that
   *  revoke, and one a Disconnect asked to end is "removed", whoever revokes it. */
  revoke(state: AccountState, row: PairingEntry, reason: RevokeReason): Promise<void> {
    const id = row.pairingId;
    if (this.gone.has(id)) return Promise.resolve();
    const going = this.revokes.get(id);
    if (going) return going;
    const revoke = this.revokeOne(state, id, this.run?.asked.has(id) ? "removed" : reason)
      .then(() => { this.gone.add(id); })
      .finally(() => this.revokes.delete(id));
    this.revokes.set(id, revoke);
    return revoke;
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

/** This desktop took on a pairing that the Disconnect was not for. */
const tookOnAnother = (run: Run): boolean => run.adopted !== null && !run.asked.has(run.adopted.pairingId);
