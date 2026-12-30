// AgentxosAccountManager — the desktop server's orchestration of agentxos account
// setup: device-code login → device registration → QR pairing → discover the paired
// phone. The in-app account page drives it through thin HTTP endpoints that call
// startLogin()/startPairing()/status()/signOut(); the actual device-code + pairing
// poll loops run in the BACKGROUND here, and the page reflects their progress by
// polling status() (the in-flight login prompt / pairing QR live in this manager).
//
// Pure over injected deps (api client, identity, storage fns, QR renderer, clock/sleep),
// so the whole flow unit-tests offline with fakes. The one stateful thing it owns is the
// in-flight UI state (loginPrompt / pairing); persisted state lives in storage.ts.

import { deviceCodeLogin, withDeviceKey, type LoginPrompt } from "../vendor/index.js";
import type {
  StartedDeviceCode,
  DeviceCodePoll,
  RegisteredDevice,
  IssuedPairing,
  PairingEntry,
  RevokeReason,
} from "../vendor/index.js";
import type { DeviceIdentity } from "./identity.js";
import { pinnedKeyFor } from "../signal-auth.js";
import { PhoneDisconnect, oldPhoneLeft } from "./phone-disconnect.js";
import type { AccountState } from "./storage.js";

/** The api surface the manager uses (AgentxosApiClient satisfies it; tests fake it). */
export interface AccountApi {
  startDeviceCode(): Promise<StartedDeviceCode>;
  pollDeviceCode(deviceCode: string): Promise<DeviceCodePoll>;
  registerDevice(
    token: string,
    input: { kind: "desktop" | "phone"; publicKey: string; label: string },
  ): Promise<RegisteredDevice>;
  requestPairingChallenge(token: string, desktopDeviceId: string): Promise<IssuedPairing>;
  listPairings(token: string): Promise<PairingEntry[]>;
  revokePairing(token: string, pairingId: string, reason: RevokeReason): Promise<void>;
}

/** What the account page renders. `login`/`pairing` are non-null only while a flow is
 *  in progress; persisted facts (signedIn/paired) come from storage. */
export interface AccountStatus {
  signedIn: boolean;
  email: string | null;
  deviceId: string | null;
  paired: boolean;
  pairedPhoneId: string | null;
  /** The paired phone's key is pinned, so every connection from it is checked
   *  (signal-auth.ts). False for a pairing made before pinning existed. */
  phoneVerified: boolean;
  /** A Disconnect may have ended the pairing, wholly or in part, and nothing has
   *  confirmed it: whether `paired` still holds is not known. */
  disconnectUnconfirmed: boolean;
  /** In-flight device-code login prompt (what to type + where), or null. */
  login: LoginPrompt | null;
  /** In-flight pairing QR (data URL + challenge expiry), or null. */
  pairing: { qrDataUrl: string; expiresAt: number } | null;
  /** Last actionable error from a flow, surfaced to the page (§16). */
  error: string | null;
}

export interface AccountManagerDeps {
  api: AccountApi;
  /** This machine's stable identity (getOrCreateDeviceIdentity). */
  identity: () => DeviceIdentity;
  /** A human label for this device on registration (e.g. os.hostname()). */
  deviceLabel: string;
  loadState: () => AccountState | null;
  saveState: (state: AccountState) => void;
  updateState: (patch: Partial<AccountState>) => AccountState | null;
  clearState: () => void;
  renderQr: (text: string) => Promise<string>;
  /** This desktop's public key as the QR carries it (identity.ts rawPublicKey). */
  rawPublicKey: () => string;
  /** A fresh one-time pairing secret: 32 random bytes, unpadded base64url. */
  newPairingSecret: () => string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Called once a pairing is established — the activation hook starts broker presence. */
  onPaired?: (state: AccountState) => void;
}

/** Poll interval while waiting for the phone to scan + redeem the QR. */
const PAIR_POLL_MS = 2000;
/** Grace after the challenge expiry to catch a pairing created just before it. */
const PAIR_GRACE_MS = 5000;

const rowKey = (p: PairingEntry) => `${p.pairingId}|${p.phoneDeviceId}`;

export class AgentxosAccountManager {
  private readonly deps: AccountManagerDeps;
  private loginPrompt: LoginPrompt | null = null;
  private loginRunning = false;
  private pairing: { qrDataUrl: string; expiresAt: number } | null = null;
  private pairingRunning = false;
  private error: string | null = null;
  private readonly disconnect: PhoneDisconnect;

  constructor(deps: AccountManagerDeps) {
    this.deps = deps;
    this.disconnect = new PhoneDisconnect(deps);
  }

  status(): AccountStatus {
    const s = this.deps.loadState();
    return {
      signedIn: s !== null,
      email: s?.email ?? null,
      deviceId: s?.deviceId ?? null,
      paired: Boolean(s?.pairedPhoneId),
      pairedPhoneId: s?.pairedPhoneId ?? null,
      phoneVerified: s ? pinnedKeyFor(s) !== null : false,
      disconnectUnconfirmed: s ? this.disconnect.unconfirmed(s) : false,
      login: this.loginPrompt,
      pairing: this.pairing,
      error: this.error,
    };
  }

  /** Begin device-code login (no-op if already signed in or a login is running). The
   *  poll runs in the background; the page sees the prompt via status(). Returns the
   *  background task so tests can await completion. */
  startLogin(): Promise<void> {
    if (this.loginRunning || this.deps.loadState()) return Promise.resolve();
    this.loginRunning = true;
    this.error = null;
    return this.runLogin();
  }

  private async runLogin(): Promise<void> {
    try {
      const result = await deviceCodeLogin({
        api: this.deps.api,
        onPrompt: (p) => {
          this.loginPrompt = p;
        },
        sleep: this.deps.sleep,
        now: this.deps.now,
      });
      if (!result.ok) {
        this.error = loginErrorMessage(result.reason);
        return;
      }
      // Register THIS desktop under the account (idempotent on the public key).
      const id = this.deps.identity();
      const reg = await this.deps.api.registerDevice(result.token, {
        kind: "desktop",
        publicKey: id.publicKey,
        label: this.deps.deviceLabel,
      });
      const saved: AccountState = {
        email: result.email,
        sessionToken: result.token,
        deviceId: reg.deviceId,
        sessionRenewedAt: this.deps.now(),
      };
      this.deps.saveState(saved);
      // A returning user (signed out, then back in) is still paired server-side — sign-out
      // never revokes the pairing. Reconcile so we show "Connected" instead of a QR that
      // can't pair anything. Best-effort: a failed lookup just falls through to the pairing
      // screen, whose own guard re-checks before ever showing a QR.
      try { await this.adoptExistingPairing(saved); } catch { /* best-effort reconcile */ }
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.loginRunning = false;
      this.loginPrompt = null;
    }
  }

  /** Adopt this desktop's existing server-side pairing if one is live. Sign-out clears the
   *  LOCAL pairing but never the server record, and redeem is idempotent (re-scanning the
   *  same phone returns the SAME pairing) — so a pre-existing pairing means we ARE paired and
   *  there is nothing to scan. Sets pairedPhoneId + fires onPaired. Returns whether it found one. */
  private async adoptExistingPairing(state: AccountState): Promise<boolean> {
    const rows = await this.disconnect.pairings(state);
    if (!rows[0]) return false;
    await this.adopt(state, rows[0], rows);
    return true;
  }

  /** Take the phone of `row` as this desktop's one phone, then revoke this desktop's pairings with
   *  any other phone (`rows`: this desktop's pairings as last listed). The desktop dials
   *  one phone only, so an older row did nothing but leave a replaced phone waiting at
   *  the broker for a desktop that never came, shown as plain "disconnected" (an S24,
   *  2026-12-14). Revoked, the broker refuses it as not_paired, and the phone says that
   *  another phone took its place ("replaced": the phone stays signed in). One phone at a time is the owner's call.
   *  Nothing is taken on for an account signed out of since `state` was read. */
  private async adopt(state: AccountState, row: PairingEntry, rows: PairingEntry[]): Promise<void> {
    if (this.deps.loadState()?.deviceId !== state.deviceId) return;
    const next = this.deps.updateState({ pairedPhoneId: row.phoneDeviceId, ...this.disconnect.tookOn(state, row) });
    if (next) this.deps.onPaired?.(next);
    try {
      await this.revokeOtherPhones(state, row.phoneDeviceId, rows);
    } catch (e) {
      this.error = oldPhoneLeft((e as Error).message);
    }
  }

  /** Revoke this desktop's pairings (`rows`) with any phone but `keep`. Throws on the
   *  first that fails. */
  private async revokeOtherPhones(state: AccountState, keep: string, rows: PairingEntry[]): Promise<void> {
    for (const p of rows.filter((r) => r.phoneDeviceId !== keep)) {
      await this.disconnect.revoke(state, p, "replaced");
    }
  }

  /** Begin pairing: request a challenge, show its QR, then poll until a phone redeems
   *  it and the pairing appears. No-op if not signed in / already paired / running.
   *  `force` shows a QR even while paired (re-pair): a phone that never actually scanned
   *  this desktop — login adopts lingering server pairings, so "Connected" doesn't prove
   *  the phone knows about us — can scan it without a destructive Disconnect first. */
  startPairing(opts: { force?: boolean } = {}): Promise<void> {
    const state = this.deps.loadState();
    if (!state || this.pairingRunning) return Promise.resolve();
    if (state.pairedPhoneId && !opts.force) return Promise.resolve();
    this.pairingRunning = true;
    this.error = null;
    return this.runPairing(state, Boolean(opts.force && state.pairedPhoneId));
  }

  private async runPairing(state: AccountState, repair: boolean): Promise<void> {
    try {
      // Already paired server-side? Adopt it instead of issuing a challenge: the poll below
      // would otherwise find the stale pairing on its first tick and "complete" instantly,
      // tearing the QR down before you could scan it. A forced re-pair instead SNAPSHOTS
      // every existing row, so the poll completes only on a row it has not seen — the
      // pairing the scanning phone just created — never on a pre-existing one.
      let seen = new Set<string>();
      if (repair) {
        const rows = await this.disconnect.pairings(state);
        // Behind the server? A phone that already redeemed this desktop's QR has a row a
        // re-scan would only return again (redeem is idempotent) — adopt it, no QR.
        if (rows[0] && rows[0].phoneDeviceId !== state.pairedPhoneId) {
          await this.adopt(state, rows[0], rows);
          return;
        }
        // A phone this desktop no longer dials can't reach it, but its pairing stayed live
        // until 2026-12-14, and redeem is idempotent: that phone scanning to come back
        // would get its old row again, which the poll can't tell from nothing scanning.
        // Revoked first, its scan makes a new row.
        try {
          await this.revokeOtherPhones(state, state.pairedPhoneId ?? "", rows);
        } catch (e) {
          this.error = `Couldn't remove an old phone's pairing before showing the code (${(e as Error).message}). Try again.`;
          return;
        }
        seen = new Set(rows.filter((r) => r.phoneDeviceId === state.pairedPhoneId).map(rowKey));
      } else if (await this.adoptExistingPairing(state)) return;
      const issued = await this.deps.api.requestPairingChallenge(state.sessionToken, state.deviceId);
      this.pairing = { qrDataUrl: await this.deps.renderQr(this.withKey(issued.qrPayload)), expiresAt: issued.expiresAt };

      const deadline = issued.expiresAt + PAIR_GRACE_MS;
      while (this.deps.now() < deadline) {
        await this.deps.sleep(PAIR_POLL_MS);
        const rows = await this.disconnect.pairings(state);
        const fresh = rows.find((p) => !seen.has(rowKey(p)));
        if (fresh) {
          await this.adopt(state, fresh, rows);
          return;
        }
      }
      // A same-phone re-scan redeems idempotently (same row, no change to detect) and needs
      // no state change here — so a re-pair QR lapsing is NOT an error; we're still paired.
      if (!repair) this.error = "Pairing timed out — generate a new QR and scan it again.";
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.pairingRunning = false;
      this.pairing = null;
    }
  }

  /** Add this desktop's key and a fresh pairing secret to the server's QR payload, so the
   *  phone that scans it can prove so on its first connection (signal-auth.ts). Neither
   *  passes through the server or the broker. The secret is saved first: the QR must
   *  never show one the desktop can't check. */
  private withKey(serverPayload: string): string {
    const secret = this.deps.newPairingSecret();
    const shown = withDeviceKey(serverPayload, this.deps.rawPublicKey(), secret);
    if (!shown) return serverPayload;
    this.deps.updateState({ pairingSecret: secret });
    return shown;
  }

  /** Disconnect the paired phone for REAL: revoke the server-side pairing (not just the
   *  local record — sign-out leaves the pairing live, which is why a re-login re-adopts it)
   *  and clear pairedPhoneId. "removed" signs the phone out too. Returns why it did not
   *  finish, or null. After this the page drops to "Pair your phone", unless a phone paired
   *  while it was on its way: that one stays, and status() says so. Unfinished, this desktop
   *  keeps its record, so trying again finishes it; what is known of the phone is
   *  phone-disconnect.ts's. No-op if signed out. */
  async unpair(): Promise<string | null> {
    const state = this.deps.loadState();
    if (!state) return null;
    this.error = null;
    const failed = await this.disconnect.press(state);
    if (failed === null) await this.takeOnNewer(state);
    const now = this.deps.loadState();
    if (now?.deviceId !== state.deviceId) return failed; // signed out since: not this page's to say
    this.error = failed ?? (now.pairedPhoneId ? "The phone was disconnected. A phone that scanned the code since then is connected." : null);
    return failed;
  }

  /** A phone that paired while a Disconnect was on its way, unnoticed here, is live at the
   *  site: take it on. Best-effort, as at sign-in: the next pairing screen looks again. */
  private async takeOnNewer(state: AccountState): Promise<void> {
    const now = this.deps.loadState();
    if (!now || now.pairedPhoneId) return;
    try {
      const rows = await this.disconnect.pairings(state);
      if (rows[0]) await this.adopt(state, rows[0], rows);
    } catch { /* what was asked is done */ }
  }

  /** Surface a terminal broker auth refusal on the account page. The persisted session
   *  LOOKS signed-in ("Connected"), but the broker rejects its token/pairing — without
   *  this the desktop's presence loop died quietly and the user had no idea why the
   *  phone couldn't connect. Cleared by the next startLogin/signOut. */
  flagSessionInvalid(message: string): void {
    this.error = message;
  }

  /** Sign out: clear the persisted session (the keypair identity is kept). In-flight
   *  state is reset; the caller stops any broker presence. */
  signOut(): void {
    this.deps.clearState();
    this.loginPrompt = null;
    this.pairing = null;
    this.error = null;
  }
}

/** Actionable copy for a terminal login outcome (§16). */
function loginErrorMessage(reason: "expired" | "denied" | "aborted"): string {
  if (reason === "expired") return "Sign-in timed out. Start again to get a new code.";
  if (reason === "denied") return "That sign-in code was rejected. Start again.";
  return "Sign-in was cancelled.";
}
