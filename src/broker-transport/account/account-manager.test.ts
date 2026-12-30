import { describe, it, expect } from "vitest";
import { AgentxosAccountManager, type AccountApi, type AccountManagerDeps } from "./account-manager.js";
import type { AccountState } from "./storage.js";
import { AgentxosApiClient, ApiError, parseQrPayload, type DeviceCodePoll, type PairingEntry, type StartedDeviceCode } from "../vendor/index.js";

const STARTED: StartedDeviceCode = {
  deviceCode: "dc", userCode: "ABCD2345", userCodeDisplay: "ABCD-2345",
  verificationUri: "https://app.agentxos.ai/link", verificationUriComplete: "https://app.agentxos.ai/link?code=ABCD2345",
  expiresIn: 600, interval: 5,
};

const DESKTOP_KEY = "K".repeat(43);

/** A controllable fake of the account API + an in-memory store. */
function harness(opts: { polls?: DeviceCodePoll[]; pairings?: () => PairingEntry[]; revokeFails?: boolean; revokePairing?: AccountApi["revokePairing"] } = {}) {
  let state: AccountState | null = null;
  let pollI = 0;
  const polls = opts.polls ?? [{ status: "approved", token: "TOK", accountId: "acct-1", email: "a@b.co" }];
  const registered: unknown[] = [];
  const revoked = new Set<string>();
  const reasons: Record<string, string> = {};
  let challenges = 0;
  const api: AccountApi = {
    startDeviceCode: async () => STARTED,
    pollDeviceCode: async () => polls[Math.min(pollI++, polls.length - 1)],
    registerDevice: async (token, input) => {
      registered.push({ token, input });
      return { deviceId: "desk-1", created: true };
    },
    requestPairingChallenge: async () => { challenges++; return { code: "C", expiresAt: 90_000, qrPayload: '{"v":1,"code":"C","connectUrl":"u"}' }; },
    listPairings: async () => (opts.pairings ? opts.pairings() : []).filter((p) => !revoked.has(p.pairingId)),
    revokePairing: async (token, pairingId, reason) => {
      if (opts.revokeFails) throw new Error("agentxos 503");
      await opts.revokePairing?.(token, pairingId, reason);
      reasons[pairingId] = reason;
      revoked.add(pairingId);
    },
  };
  let t = 0;
  const shownQrs: string[] = [];
  const deps: AccountManagerDeps = {
    api,
    identity: () => ({ publicKey: "PUBPEM", privateKey: "PRIVPEM" }),
    deviceLabel: "Test-Mac",
    loadState: () => state,
    saveState: (s) => { state = s; },
    updateState: (patch) => { state = state ? { ...state, ...patch } : null; return state; },
    clearState: () => { state = null; },
    renderQr: async (text) => {
      shownQrs.push(text);
      return `data:image/png;base64,${Buffer.from(text).toString("base64")}`;
    },
    rawPublicKey: () => DESKTOP_KEY,
    newPairingSecret: () => `${"s".repeat(42)}${challenges}`,
    sleep: async () => { t += 2000; },
    now: () => t,
  };
  return { manager: new AgentxosAccountManager(deps), getState: () => state, registered, challengeCount: () => challenges, shownQrs, revoked, reasons };
}

const PAIRING = (over: Partial<PairingEntry> = {}): PairingEntry => ({
  pairingId: "p1", desktopDeviceId: "desk-1", phoneDeviceId: "phone-9", desktopLabel: null, phoneLabel: null, createdAt: 1, ...over,
});

describe("AgentxosAccountManager — login", () => {
  it("logs in, registers the desktop, and persists the session", async () => {
    const { manager, getState, registered } = harness({
      polls: [{ status: "pending" }, { status: "approved", token: "TOK", accountId: "acct-1", email: "a@b.co" }],
    });
    await manager.startLogin();
    const s = getState();
    expect(s).toMatchObject({ email: "a@b.co", sessionToken: "TOK", deviceId: "desk-1" });
    expect(registered).toEqual([{ token: "TOK", input: { kind: "desktop", publicKey: "PUBPEM", label: "Test-Mac" } }]);
    expect(manager.status().signedIn).toBe(true);
  });

  it("surfaces an actionable error when the grant is denied (and stays signed out)", async () => {
    const { manager, getState } = harness({ polls: [{ status: "denied" }] });
    await manager.startLogin();
    expect(getState()).toBeNull();
    expect(manager.status().error).toMatch(/rejected/i);
  });

  it("does not start a second login when already signed in", async () => {
    const { manager } = harness();
    await manager.startLogin(); // signs in
    const before = manager.status();
    await manager.startLogin(); // no-op
    expect(manager.status().signedIn).toBe(before.signedIn);
  });
});

describe("AgentxosAccountManager — pairing", () => {
  it("issues a QR and discovers a phone that pairs DURING the poll", async () => {
    // No pairing exists at login or when the QR goes up; the phone scans on a later poll.
    // listPairings is hit at login-reconcile, the startPairing adopt-check, then each poll —
    // so gate the pairing to appear only after the QR is shown (3rd call onward).
    let calls = 0;
    const { manager, getState, challengeCount } = harness({
      pairings: () => (++calls >= 3 ? [PAIRING()] : []),
    });
    await manager.startLogin();
    await manager.startPairing();
    expect(challengeCount()).toBe(1); // a QR was genuinely issued
    expect(getState()?.pairedPhoneId).toBe("phone-9");
    expect(manager.status().paired).toBe(true);
  });

  it("adopts an existing server-side pairing at login instead of showing a QR", async () => {
    // The bug: sign-out clears the LOCAL pairing but never the server record, so a returning
    // user is still paired. We must adopt it (→ Connected), NOT issue a QR that completes
    // instantly off the stale record and tears the window down before a scan. Regression.
    const { manager, getState, challengeCount } = harness({ pairings: () => [PAIRING()] });
    await manager.startLogin(); // login-time reconcile adopts it
    expect(getState()?.pairedPhoneId).toBe("phone-9");
    expect(manager.status().paired).toBe(true);
    expect(manager.status().pairing).toBeNull(); // never showed a QR
    expect(challengeCount()).toBe(0); // no challenge requested at all
  });

  it("startPairing adopts a pairing that appeared after login, without issuing a QR", async () => {
    // Defense in depth: if login-reconcile missed it (lookup failed, or the pairing landed
    // later), the startPairing guard still adopts rather than showing a doomed QR.
    let exists = false;
    const { manager, getState, challengeCount } = harness({ pairings: () => (exists ? [PAIRING()] : []) });
    await manager.startLogin();
    expect(manager.status().paired).toBe(false);
    exists = true;
    await manager.startPairing();
    expect(challengeCount()).toBe(0); // guard adopted at the first listPairings — no QR
    expect(getState()?.pairedPhoneId).toBe("phone-9");
  });

  it("times out with an actionable error if no phone pairs before expiry", async () => {
    const { manager } = harness({ pairings: () => [] }); // never pairs
    await manager.startLogin();
    await manager.startPairing();
    expect(manager.status().paired).toBe(false);
    expect(manager.status().error).toMatch(/timed out/i);
  });

  it("won't pair when signed out", async () => {
    const { manager } = harness();
    await manager.startPairing(); // not signed in → no-op
    expect(manager.status().pairing).toBeNull();
  });

  it("force startPairing issues a re-pair QR while paired instead of no-opping or completing instantly", async () => {
    // The bug: login adopts a lingering server pairing → "Connected" — but that never
    // proves the PHONE scanned this desktop (fresh install / phone paired elsewhere).
    // A forced start must genuinely issue a challenge, not adopt-and-return, and the
    // poll must NOT "complete" off the pre-existing row on its first tick.
    const { manager, getState, challengeCount } = harness({ pairings: () => [PAIRING()] });
    await manager.startLogin(); // adopts the lingering pairing → paired
    expect(manager.status().paired).toBe(true);
    await manager.startPairing({ force: true });
    expect(challengeCount()).toBe(1); // a QR was genuinely issued
    // The row never changed (nothing scanned / same phone re-scanned idempotently):
    // still paired to the same phone, and NO timeout error — lapsing back is normal.
    expect(getState()?.pairedPhoneId).toBe("phone-9");
    expect(manager.status().error).toBeNull();
    expect(manager.status().pairing).toBeNull(); // QR torn down after expiry
  });

  it("force startPairing adopts a DIFFERENT phone that redeems the re-pair QR", async () => {
    // listPairings call order: 1 = login reconcile, 2 = the re-pair prior-row snapshot,
    // 3+ = poll ticks — so the replacement row appears only once the QR is up.
    let calls = 0;
    const { manager, getState } = harness({
      pairings: () => (++calls >= 3 ? [PAIRING({ pairingId: "p2", phoneDeviceId: "phone-2" })] : [PAIRING()]),
    });
    await manager.startLogin(); // adopts phone-9
    await manager.startPairing({ force: true });
    expect(getState()?.pairedPhoneId).toBe("phone-2"); // re-targeted to the new phone
    expect(manager.status().error).toBeNull();
  });

  // 2026-11-06: the server KEEPS the old row when a second phone pairs, and lists it
  // first. Taking the first row for this desktop never saw the new phone; the Mac
  // stayed on the July phone and the new one got "couldn't connect".
  it("a re-pair adopts the new phone when the server keeps the old pairing listed first", async () => {
    let calls = 0;
    const oldRow = PAIRING({ pairingId: "p-july", phoneDeviceId: "phone-s24", createdAt: 1_783_971_854_587 });
    const newRow = PAIRING({ pairingId: "p-today", phoneDeviceId: "phone-s10", createdAt: 1_794_009_060_490 });
    const { manager, getState } = harness({ pairings: () => (++calls >= 3 ? [oldRow, newRow] : [oldRow]) });
    await manager.startLogin();
    expect(getState()?.pairedPhoneId).toBe("phone-s24");
    await manager.startPairing({ force: true });
    expect(getState()?.pairedPhoneId).toBe("phone-s10");
  });

  it("a re-pair on a desktop behind the server adopts the phone that already paired, without a QR", async () => {
    let calls = 0;
    const oldRow = PAIRING({ pairingId: "p-july", phoneDeviceId: "phone-s24", createdAt: 1 });
    const newRow = PAIRING({ pairingId: "p-today", phoneDeviceId: "phone-s10", createdAt: 2 });
    // Login saw only July; the S10 then paired while this desktop missed it.
    const { manager, getState, challengeCount } = harness({ pairings: () => (++calls >= 2 ? [oldRow, newRow] : [oldRow]) });
    await manager.startLogin();
    expect(getState()?.pairedPhoneId).toBe("phone-s24");
    await manager.startPairing({ force: true });
    expect(getState()?.pairedPhoneId).toBe("phone-s10");
    expect(challengeCount()).toBe(0);
  });

  it("Disconnect revokes every pairing of this desktop, so a sign-in re-adopts none", async () => {
    const { manager, getState } = harness({ pairings: () => [
      PAIRING({ pairingId: "p-july", phoneDeviceId: "phone-s24", createdAt: 1 }),
      PAIRING({ pairingId: "p-today", phoneDeviceId: "phone-s10", createdAt: 2 }),
    ] });
    await manager.startLogin();
    await manager.unpair();
    expect(getState()?.pairedPhoneId).toBeUndefined();
    await manager.startLogin();
    expect(getState()?.pairedPhoneId).toBeUndefined();
  });

  // "removed" signs the phone out, "replaced" only ends its pairing.
  const TWO = () => [
    PAIRING({ pairingId: "p-s24", phoneDeviceId: "phone-s24", createdAt: 1 }),
    PAIRING({ pairingId: "p-s10", phoneDeviceId: "phone-s10", createdAt: 2 }),
  ];

  it("says why a pairing ends: a phone another took the place of is replaced, every phone Disconnect finds is removed", async () => {
    let listed = TWO();
    const { manager, reasons } = harness({ pairings: () => listed });
    await manager.startLogin();
    expect(reasons).toEqual({ "p-s24": "replaced" });
    // Two listed again: a phone whose old pairing stayed live.
    listed = [...TWO(), PAIRING({ pairingId: "p-old", phoneDeviceId: "phone-old", createdAt: 0 })];
    await manager.unpair();
    expect(reasons).toEqual({ "p-s24": "replaced", "p-s10": "removed", "p-old": "removed" });
  });

  it("says replaced for a phone revoked before the re-pair QR and for one the scan replaces", async () => {
    let calls = 0;
    const [s24, s10] = TWO();
    const next = PAIRING({ pairingId: "p-new", phoneDeviceId: "phone-new", createdAt: 3 });
    const { manager, reasons } = harness({ pairings: () => (++calls === 1 ? [s10] : calls === 2 ? [s24, s10] : [s24, s10, next]) });
    await manager.startLogin();
    await manager.startPairing({ force: true });
    expect(reasons).toEqual({ "p-s24": "replaced", "p-s10": "replaced" });
  });

  it("works with an account site from before the reason, which reads the pairing id alone", async () => {
    const sent: unknown[] = [];
    const site = new AgentxosApiClient("https://site.test", (async (_url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body) as { pairingId: string };
      sent.push(body);
      return new Response(JSON.stringify({ ok: Boolean(body.pairingId) }), { status: 200, headers: { "content-type": "application/json" } });
    }) as never);
    const { manager, getState } = harness({ pairings: TWO, revokePairing: (...args) => site.revokePairing(...args) });
    await manager.startLogin();
    expect(manager.status().error).toBeNull();
    await manager.unpair();
    expect(sent).toEqual([{ pairingId: "p-s24", reason: "replaced" }, { pairingId: "p-s10", reason: "removed" }]);
    expect(manager.status()).toMatchObject({ paired: false, error: null });
    expect(getState()?.pairedPhoneId).toBeUndefined();
  });

  it("a Disconnect the account site did not take keeps the pairing, and says so", async () => {
    let refusal: ApiError | null = new ApiError(403, "forbidden", "not yours");
    const { manager, getState } = harness({ pairings: () => [PAIRING()], revokePairing: async () => { if (refusal) throw refusal; } });
    await manager.startLogin();
    const why = await manager.unpair();
    expect(why).toMatch(/was not disconnected \(not yours\)/);
    expect(manager.status()).toMatchObject({ paired: true, disconnectUnconfirmed: false, error: why });
    refusal = null;
    expect(await manager.unpair()).toBeNull();
    expect(getState()?.pairedPhoneId).toBeUndefined();
  });

  it("a Disconnect that never reached the site's list says the phone is still connected", async () => {
    let down = false;
    const { manager } = harness({ pairings: () => { if (down) throw new ApiError(0, "network_error", "no route"); return [PAIRING()]; } });
    await manager.startLogin();
    down = true;
    expect(await manager.unpair()).toMatch(/was not disconnected \(no route\)/);
    expect(manager.status().disconnectUnconfirmed).toBe(false);
  });

  // The site may have taken the pairing away, so nobody is told the phone is still connected.
  describe("a Disconnect whose end is not known", () => {
    const unconfirmed = /could not be confirmed that the phone was disconnected \(.+\)\. Try again\./;

    it("one row revoked, then an older one refused: says so, and trying again finishes it", async () => {
      let older = true;
      const { manager, getState, revoked } = harness({ pairings: TWO, revokePairing: async (_t, id, reason) => {
        if (reason === "replaced" || (id === "p-s24" && older)) throw new ApiError(503, "http_503", "busy");
      } });
      await manager.startLogin();
      expect(await manager.unpair()).toMatch(unconfirmed);
      expect([...revoked]).toEqual(["p-s10"]);
      expect(manager.status()).toMatchObject({ paired: true, disconnectUnconfirmed: true });
      older = false;
      expect(await manager.unpair()).toBeNull();
      expect(manager.status()).toMatchObject({ paired: false, disconnectUnconfirmed: false, error: null });
      expect(getState()).toMatchObject({ sessionToken: "TOK" });
    });

    for (const [name, lost] of Object.entries({
      "no answer": new ApiError(0, "network_error", "fetch failed"),
      "an answer that cannot be read": new ApiError(0, "unreadable_answer", "cut off"),
      "a server error": new ApiError(503, "http_503", "busy"),
    })) {
      it(`the revoke got ${name}: says so until a try finishes, even when the next cannot reach the site`, async () => {
        let gone = false;
        let down = false;
        const { manager } = harness({
          pairings: () => { if (down) throw new ApiError(0, "network_error", "no route"); return gone ? [] : [PAIRING()]; },
          revokePairing: async () => { gone = true; throw lost; },
        });
        await manager.startLogin();
        expect(await manager.unpair()).toMatch(unconfirmed);
        down = true;
        expect(await manager.unpair()).toMatch(unconfirmed);
        expect(manager.status().disconnectUnconfirmed).toBe(true);
        down = false;
        expect(await manager.unpair()).toBeNull();
        expect(manager.status()).toMatchObject({ paired: false, disconnectUnconfirmed: false });
      });
    }

    it("is over once a phone pairs again", async () => {
      let rows = [PAIRING()];
      const { manager } = harness({ pairings: () => rows, revokePairing: async () => { throw new ApiError(0, "network_error", "fetch failed"); } });
      await manager.startLogin();
      await manager.unpair();
      rows = [PAIRING({ pairingId: "p2", phoneDeviceId: "phone-new", createdAt: 5 })];
      await manager.startPairing({ force: true });
      expect(manager.status()).toMatchObject({ paired: true, pairedPhoneId: "phone-new", disconnectUnconfirmed: false });
    });
  });

  it("signing in adopts this desktop's newest pairing, not the first listed", async () => {
    const { manager, getState } = harness({ pairings: () => [
      PAIRING({ pairingId: "p-july", phoneDeviceId: "phone-s24", createdAt: 1 }),
      PAIRING({ pairingId: "p-today", phoneDeviceId: "phone-s10", createdAt: 2 }),
    ] });
    await manager.startLogin();
    expect(getState()?.pairedPhoneId).toBe("phone-s10");
  });

  // One phone at a time (owner, 2026-12-14): pairing the S10 left the S24's pairing live,
  // so the S24 sat at the broker for a desktop that never came and showed only
  // "disconnected". The phone this desktop takes on is the only one left paired.
  it("a different phone that scans the re-pair QR replaces the old one, whose pairing is revoked", async () => {
    let calls = 0;
    const oldRow = PAIRING({ pairingId: "p-s24", phoneDeviceId: "phone-s24", createdAt: 1 });
    const newRow = PAIRING({ pairingId: "p-s10", phoneDeviceId: "phone-s10", createdAt: 2 });
    const { manager, getState, revoked } = harness({ pairings: () => (++calls >= 3 ? [oldRow, newRow] : [oldRow]) });
    await manager.startLogin();
    await manager.startPairing({ force: true });
    expect(getState()?.pairedPhoneId).toBe("phone-s10");
    expect([...revoked]).toEqual(["p-s24"]);
    expect(manager.status().error).toBeNull();
  });

  // The S24 kept a live pairing it could not use (from before old ones were revoked), and
  // redeem is idempotent: its scan to come back returned that same row, which the poll
  // reads as nothing scanned. The re-pair QR now revokes it first, so the scan is new.
  it("switching back to a phone whose old pairing was left live: it is revoked before the QR, so the scan registers", async () => {
    let calls = 0;
    const s24Old = PAIRING({ pairingId: "p-s24-old", phoneDeviceId: "phone-s24", createdAt: 1 });
    const s10 = PAIRING({ pairingId: "p-s10", phoneDeviceId: "phone-s10", createdAt: 2 });
    const s24New = PAIRING({ pairingId: "p-s24-new", phoneDeviceId: "phone-s24", createdAt: 3 });
    // 1 = login (sees only the S10), 2 = the re-pair snapshot, 3+ = the S24 has scanned.
    const { manager, getState, revoked, challengeCount } = harness({ pairings: () => {
      calls++;
      return calls === 1 ? [s10] : calls === 2 ? [s24Old, s10] : [s24Old, s10, s24New];
    } });
    await manager.startLogin();
    await manager.startPairing({ force: true });
    expect(challengeCount()).toBe(1);
    expect(getState()?.pairedPhoneId).toBe("phone-s24");
    expect([...revoked]).toEqual(["p-s24-old", "p-s10"]);
  });

  it("the re-pair QR is not shown while an old phone's pairing cannot be revoked", async () => {
    let calls = 0;
    const { manager, challengeCount } = harness({ revokeFails: true, pairings: () => (++calls === 1
      ? [PAIRING({ pairingId: "p-s10", phoneDeviceId: "phone-s10", createdAt: 2 })]
      : [PAIRING({ pairingId: "p-s24", phoneDeviceId: "phone-s24", createdAt: 1 }), PAIRING({ pairingId: "p-s10", phoneDeviceId: "phone-s10", createdAt: 2 })]) });
    await manager.startLogin();
    await manager.startPairing({ force: true });
    expect(challengeCount()).toBe(0);
    expect(manager.status().error).toMatch(/could not be confirmed that an old phone's pairing was removed, so no code is shown \(agentxos 503\)\. Try again\./);
  });

  it("the same phone scanning again, or nothing scanning, revokes nothing", async () => {
    const { manager, getState, revoked } = harness({ pairings: () => [PAIRING()] });
    await manager.startLogin();
    await manager.startPairing({ force: true });
    expect(getState()?.pairedPhoneId).toBe("phone-9");
    expect(revoked.size).toBe(0);
  });

  it("signing in keeps the newest phone and revokes the older ones' pairings", async () => {
    const { manager, getState, revoked } = harness({ pairings: () => [
      PAIRING({ pairingId: "p-s24", phoneDeviceId: "phone-s24", createdAt: 1 }),
      PAIRING({ pairingId: "p-s10", phoneDeviceId: "phone-s10", createdAt: 2 }),
      PAIRING({ pairingId: "p-s10-again", phoneDeviceId: "phone-s10", createdAt: 3 }),
    ] });
    await manager.startLogin();
    expect(getState()?.pairedPhoneId).toBe("phone-s10");
    expect([...revoked]).toEqual(["p-s24"]); // every row of the kept phone stays
  });

  it("an old pairing that cannot be revoked leaves the new phone paired and says what to do", async () => {
    let calls = 0;
    const oldRow = PAIRING({ pairingId: "p-s24", phoneDeviceId: "phone-s24", createdAt: 1 });
    const newRow = PAIRING({ pairingId: "p-s10", phoneDeviceId: "phone-s10", createdAt: 2 });
    const { manager, getState } = harness({ revokeFails: true, pairings: () => (++calls >= 3 ? [oldRow, newRow] : [oldRow]) });
    await manager.startLogin();
    await manager.startPairing({ force: true });
    expect(getState()?.pairedPhoneId).toBe("phone-s10");
    expect(manager.status().error).toMatch(/could not be confirmed that the old phone's pairing was removed \(agentxos 503\)\. Disconnect phone, then pair again/);
  });

  it("unforced startPairing while paired stays a no-op", async () => {
    const { manager, challengeCount } = harness({ pairings: () => [PAIRING()] });
    await manager.startLogin();
    await manager.startPairing();
    expect(challengeCount()).toBe(0);
  });

  it("flagSessionInvalid surfaces on status and clears on the next login", async () => {
    // A terminal broker refusal (dead token) must be visible on the account page —
    // the persisted state still LOOKS signed-in, so without this the page says
    // Connected while the phone can never reach the desktop.
    const { manager } = harness();
    await manager.startLogin();
    manager.flagSessionInvalid("Your agentxos session expired. Sign out, then sign in again.");
    expect(manager.status().error).toMatch(/session expired/i);
    manager.signOut();
    expect(manager.status().error).toBeNull();
  });

  it("unpair revokes the server-side pairing so a re-login won't re-adopt it", async () => {
    // The user's bug: sign-out then back in stayed Connected because the broker kept the
    // pairing. unpair() must REVOKE it server-side, not just locally — proven by signing in
    // again and NOT re-adopting (listPairings is empty once revoked).
    const { manager, getState } = harness({ pairings: () => [PAIRING()] });
    await manager.startLogin();
    expect(manager.status().paired).toBe(true); // adopted the existing pairing
    await manager.unpair();
    expect(getState()?.pairedPhoneId).toBeUndefined();
    expect(manager.status().paired).toBe(false);
    manager.signOut();
    await manager.startLogin(); // sign back in
    expect(manager.status().paired).toBe(false); // stays unpaired — the revoke stuck
  });

  it("the QR carries this desktop's key and a fresh secret the desktop keeps to check the phone's proof", async () => {
    let calls = 0;
    const { manager, getState, shownQrs } = harness({ pairings: () => (++calls >= 3 ? [PAIRING()] : []) });
    await manager.startLogin();
    await manager.startPairing();
    expect(shownQrs).toHaveLength(1);
    const qr = parseQrPayload(shownQrs[0]);
    expect(qr).toMatchObject({ code: "C", connectUrl: "u", desktopKey: DESKTOP_KEY });
    expect(qr?.pairingSecret).toBe(getState()?.pairingSecret);
    expect(manager.status().phoneVerified).toBe(false); // nothing pinned until the phone proves the scan
  });

  it("a pairing reads as verified only while its pinned key belongs to the paired phone", async () => {
    const { manager, getState } = harness({ pairings: () => [PAIRING()] });
    await manager.startLogin();
    getState()!.pinnedPhone = { deviceId: "phone-9", key: "P".repeat(43) };
    expect(manager.status().phoneVerified).toBe(true);
    getState()!.pinnedPhone = { deviceId: "another-phone", key: "P".repeat(43) };
    expect(manager.status().phoneVerified).toBe(false);
  });

  it("unpair forgets the pinned key and any pending secret", async () => {
    const { manager, getState } = harness({ pairings: () => [PAIRING()] });
    await manager.startLogin();
    Object.assign(getState()!, { pinnedPhone: { deviceId: "phone-9", key: "P".repeat(43) }, pairingSecret: "x" });
    await manager.unpair();
    expect(getState()?.pinnedPhone).toBeUndefined();
    expect(getState()?.pairingSecret).toBeUndefined();
  });
});
