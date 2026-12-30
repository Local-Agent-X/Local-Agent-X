// Disconnect against an account site that answers as the real one does
// (agentxos apps/web/lib/device-revoke.ts): 409 already_revoked for a pairing that is
// gone, 404 for one it does not know, 502 when it is revoked but the broker did not
// confirm. The account is on disk, so a second manager is the app after a restart.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentxosAccountManager, type AccountManagerDeps } from "./account-manager.js";
import { clearAccountState, loadAccountState, saveAccountState, updateAccountState } from "./storage.js";
import { ApiError } from "../vendor/index.js";

interface Row { id: string; phone: string; at: number; revoked: boolean }
const row = (id: string, phone: string, at: number): Row => ({ id, phone, at, revoked: false });
const already = () => new ApiError(409, "already_revoked", "That pairing was already revoked.");
const noAnswer = () => new ApiError(0, "network_error", "Couldn't reach AgentXOS");
const UNCONFIRMED = /^It could not be confirmed that the phone was disconnected \(.+\)\. Try again\.$/;
const NOT_DONE = /^The phone was not disconnected \(.+\)\. Try again\.$/;

let dir: string;
let prev: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "axos-disc-"));
  prev = process.env.LAX_DATA_DIR;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  process.env.LAX_DATA_DIR = dir;
});
afterEach(() => {
  vi.useRealTimers();
  if (prev === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

function gate() {
  let open = () => {};
  const shut = new Promise<void>((r) => { open = r; });
  return { shut, open };
}
/** Lets what is ready run, without the clock moving. */
const soon = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const never = () => new Promise<never>(() => {});

/** The site, and this desktop paired with phone A by its row "a". */
function world(rows: Row[] = [row("a", "A", 1)]) {
  saveAccountState({ email: "a@b.co", sessionToken: "T", deviceId: "d", pairedPhoneId: "A", pinnedPhone: { deviceId: "A", key: "k" }, pairingSecret: "old" });
  const w = {
    rows,
    sent: [] as string[],
    /** Runs before the site reads a revoke, and after it did one: a throw is what the desktop gets. */
    before: async (_id: string): Promise<void> => {},
    after: async (_id: string): Promise<void> => {},
    /** Before the site reads its list, and while the answer is on its way. */
    list: async (): Promise<void> => {},
    delivery: async (): Promise<void> => {},
    tick: async (): Promise<void> => {},
    linked: [] as string[],
    unlinked: 0,
    lists: 0,
    /** The account a sign-in is for: its session and this desktop's id in it. */
    account: { token: "T2", deviceId: "d" },
    write: (_patch: object): void => {},
    live: () => rows.filter((r) => !r.revoked).map((r) => r.phone),
    start: () => {
      let t = 0;
      return new AgentxosAccountManager({
        api: {
          listPairings: async (token) => {
            w.lists++;
            await w.list();
            const listed = rows.filter((r) => !r.revoked && token !== "OTHER").map((r) => ({ pairingId: r.id, desktopDeviceId: "d", phoneDeviceId: r.phone, desktopLabel: null, phoneLabel: null, createdAt: r.at }));
            await w.delivery();
            return listed;
          },
          revokePairing: async (_token, id, reason) => {
            w.sent.push(`${id} ${reason}`);
            await w.before(id);
            const found = rows.find((r) => r.id === id);
            if (!found) throw new ApiError(404, "pairing_not_found", "That device pairing was not found on your account.");
            if (found.revoked) throw already();
            found.revoked = true;
            await w.after(id);
          },
          requestPairingChallenge: async () => ({ code: "C", qrPayload: '{"v":1,"code":"C","connectUrl":"u"}', expiresAt: t + 20_000 }),
          startDeviceCode: async () => ({ deviceCode: "dc", userCode: "U", userCodeDisplay: "U", verificationUri: "v", verificationUriComplete: "v", expiresIn: 600, interval: 5 }),
          pollDeviceCode: async () => ({ status: "approved", token: w.account.token, accountId: "acct", email: "a@b.co" }),
          registerDevice: async () => ({ deviceId: w.account.deviceId, created: false }),
        },
        loadState: loadAccountState, saveState: saveAccountState, updateState: (patch) => { w.write(patch); return updateAccountState(patch); }, clearState: clearAccountState,
        identity: () => ({ publicKey: "p", privateKey: "q" }), deviceLabel: "desk", rawPublicKey: () => "K".repeat(43),
        renderQr: async () => "qr", newPairingSecret: () => "n".repeat(43),
        sleep: async (ms) => { t += ms; await soon(); await w.tick(); }, now: () => t,
        onPaired: (s) => { w.linked.push(s.pairedPhoneId!); },
        onUnpaired: () => { w.unlinked++; },
      } satisfies AccountManagerDeps);
    },
  };
  return w;
}

describe("what the site's answer to a revoke means", () => {
  it("409: the pairing was already gone, so this phone is disconnected", async () => {
    const w = world();
    const m = w.start();
    w.before = async () => { w.rows[0].revoked = true; };
    expect(await m.unpair()).toBeNull();
    expect(m.status()).toMatchObject({ paired: false, disconnectUnconfirmed: false, error: null });
  });

  it("404: gone once the list no longer has it, not confirmed while it does or cannot be read", async () => {
    const w = world();
    const m = w.start();
    const unknown = async () => { throw new ApiError(404, "pairing_not_found", "not found"); };
    w.before = unknown;
    expect(await m.unpair()).toMatch(UNCONFIRMED);
    expect(m.status()).toMatchObject({ paired: true, disconnectUnconfirmed: true });
    w.before = async () => { w.list = async () => { throw noAnswer(); }; await unknown(); };
    expect(await m.unpair()).toMatch(UNCONFIRMED);
    w.list = async () => {};
    w.before = async () => { w.rows.length = 0; };
    expect(await m.unpair()).toBeNull();
    expect(m.status()).toMatchObject({ paired: false, disconnectUnconfirmed: false });
  });

  it("only an answer that nothing was done says the phone was not disconnected", async () => {
    for (const [status, code, said] of [[401, "unauthorized", NOT_DONE], [403, "forbidden", NOT_DONE], [429, "slow_down", NOT_DONE], [400, "invalid_body", NOT_DONE],
      [408, "http_408", UNCONFIRMED], [409, "conflict", UNCONFIRMED], [502, "disconnect_failed", UNCONFIRMED], [0, "unreadable_answer", UNCONFIRMED]] as const) {
      const w = world();
      const m = w.start();
      w.before = async () => { throw new ApiError(status, code, "x"); };
      expect(await m.unpair(), code).toMatch(said);
      expect(m.status(), code).toMatchObject({ paired: true, disconnectUnconfirmed: said === UNCONFIRMED });
      // The secret of a QR still to be proved is kept only while the phone surely is.
      expect(loadAccountState()?.pairingSecret, code).toBe(said === NOT_DONE ? "old" : undefined);
    }
  });
});

it("two presses at once are one: one revoke, one answer", async () => {
  const w = world();
  const m = w.start();
  const g = gate();
  w.after = () => g.shut;
  const presses = [m.unpair(), m.unpair()];
  await soon();
  presses.push(m.unpair());
  g.open();
  expect(await Promise.all(presses)).toEqual([null, null, null]);
  expect(w.sent).toEqual(["a removed"]);
  expect(w.lists).toBe(2); // the press, and the look for a phone paired since: not one a press
  expect(m.status()).toMatchObject({ paired: false, error: null });
});

describe("a site that takes the request and never answers", () => {
  it("the page says it is working on it, the press ends unconfirmed, and the next one asks anew", async () => {
    for (const step of ["list", "before", "after"] as const) {
      const w = world();
      const m = w.start();
      w[step] = never;
      const press = m.unpair();
      await soon();
      expect(m.status(), step).toMatchObject({ disconnecting: true });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await press, step).toMatch(step === "list" ? NOT_DONE : UNCONFIRMED);
      expect(m.status(), step).toMatchObject({ disconnecting: false, disconnectUnconfirmed: step !== "list", paired: true });
      w[step] = async () => {};
      expect(await m.unpair(), step).toBeNull();
      expect(m.status(), step).toMatchObject({ paired: false, disconnectUnconfirmed: false });
    }
  });

  it("slow answers, each in time, do not add up past half a minute", async () => {
    const w = world([1, 2, 3, 4].map((n) => row(`a${n}`, "A", n)));
    const m = w.start();
    w.before = () => new Promise((r) => setTimeout(r, 14_000));
    const press = m.unpair();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(m.status().disconnecting).toBe(false);
    expect(await press).toMatch(UNCONFIRMED);
  });

  it("the phone connection stops once the pairing is gone, not after the look for a newer phone", async () => {
    const w = world();
    const m = w.start();
    w.after = async () => { w.list = never; };
    const press = m.unpair();
    await soon();
    expect(w.unlinked).toBe(1);
    expect(m.status().paired).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await press).toBeNull();
    expect(m.status().error).toBeNull();
  });
});

it("a mark that cannot be written sends no revoke, and says why", async () => {
  const w = world();
  const m = w.start();
  w.write = () => { throw new Error("EPERM: disk"); };
  const why = await m.unpair();
  expect(why).toMatch(NOT_DONE);
  expect(why).toContain("EPERM: disk");
  expect(w.sent).toEqual([]);
  expect(m.status()).toMatchObject({ paired: true, disconnectUnconfirmed: false, error: why });
});

describe("across an app restart", () => {
  it("a lost answer is still not confirmed, with the site down too, and a press finishes it", async () => {
    const w = world();
    w.after = async () => { throw noAnswer(); };
    expect(await w.start().unpair()).toMatch(UNCONFIRMED);
    const m = w.start();
    expect(m.status()).toMatchObject({ paired: true, disconnectUnconfirmed: true });
    w.list = async () => { throw noAnswer(); };
    expect(await m.unpair()).toMatch(UNCONFIRMED);
    w.list = async () => {};
    expect(await m.unpair()).toBeNull();
    expect(w.start().status()).toMatchObject({ paired: false, disconnectUnconfirmed: false });
  });

  it("an app that ended while the revoke was on its way does not say connected", async () => {
    const w = world();
    w.before = () => new Promise(() => {});
    void w.start().unpair();
    await soon();
    expect(w.start().status().disconnectUnconfirmed).toBe(true);
  });
});

describe("a phone that pairs while the revoke is on its way", () => {
  for (const [who, phone] of [["another phone", "B"], ["the same phone, by a new pairing", "A"]]) {
    it(`${who} stays connected, and the page says so`, async () => {
      const w = world();
      const m = w.start();
      const g = gate();
      w.after = () => g.shut;
      const press = m.unpair();
      await soon();
      w.tick = async () => { if (w.rows.length === 1) w.rows.push(row("b", phone, 5)); };
      await m.startPairing({ force: true });
      g.open();
      expect(await press).toBeNull();
      expect(m.status()).toMatchObject({ paired: true, pairedPhoneId: phone, disconnectUnconfirmed: false });
      expect(m.status().error).toBe("The phone was disconnected. A phone that scanned the code since then is connected.");
      expect(w.live()).toEqual([phone]);
      expect(loadAccountState()?.pairingSecret).toBe("n".repeat(43)); // its proof can still be checked
    });
  }

  it("the phone Disconnect was for is still removed, not replaced, and its lost answer is not said of the new one", async () => {
    const w = world();
    const m = w.start();
    const g = gate();
    w.before = async () => { await g.shut; throw noAnswer(); };
    const press = m.unpair();
    await soon();
    w.rows.push(row("b", "B", 5));
    const pairing = m.startPairing({ force: true });
    await soon();
    g.open();
    expect(await press).toMatch(/now uses the new phone, but it could not be confirmed that the old phone's pairing was removed/);
    await pairing;
    expect(w.sent).toEqual(["a removed"]);
    expect(m.status()).toMatchObject({ pairedPhoneId: "B", disconnectUnconfirmed: false });
  });

  it("one the press's own list already has is not new: it is disconnected too", async () => {
    for (const [id, phone, at] of [["z", "Z", 0], ["b", "B", 5]] as const) {
      const w = world([row(id, phone, at)]); // the paired phone's own pairing ended elsewhere
      const m = w.start();
      const g = gate();
      w.list = () => g.shut;
      const press = m.unpair();
      w.list = async () => {};
      await m.startPairing({ force: true });
      expect(m.status().pairedPhoneId).toBe(phone);
      g.open();
      expect(await press).toBeNull();
      expect(w.live()).toEqual([]);
      expect(m.status()).toMatchObject({ paired: false, error: null });
    }
  });

  it("a press whose list failed, after the new phone's pairing ended the old one, does not say nothing was done", async () => {
    const w = world();
    const m = w.start();
    const g = gate();
    w.list = async () => { await g.shut; throw noAnswer(); };
    const press = m.unpair();
    w.list = async () => {};
    w.rows.push(row("b", "B", 5));
    await m.startPairing({ force: true });
    g.open();
    expect(w.live()).toEqual(["B"]);
    expect(await press).toMatch(UNCONFIRMED);
  });

  it("one this computer had not noticed yet is taken on, not left live and unknown", async () => {
    const w = world();
    const m = w.start();
    w.after = async () => { w.rows.push(row("b", "B", 5)); };
    expect(await m.unpair()).toBeNull();
    expect(m.status()).toMatchObject({ paired: true, pairedPhoneId: "B" });
    expect(w.linked).toEqual(["B"]);
    expect(w.live()).toEqual(["B"]);
  });
});

it("a list read before the pairings ended does not bring one of them back", async () => {
  const w = world([row("a", "A", 2), row("z", "Z", 1)]);
  const m = w.start();
  const older = gate();
  const late = gate();
  w.before = async (id) => { if (id === "z") await older.shut; };
  const press = m.unpair();
  await soon();
  w.delivery = () => late.shut;
  const pairing = m.startPairing({ force: true }); // its list still has the older phone
  await soon();
  w.delivery = async () => {};
  older.open();
  expect(await press).toBeNull();
  late.open();
  await pairing;
  expect(m.status()).toMatchObject({ paired: false, pairedPhoneId: null });
  expect(w.linked).toEqual([]);
});

it("a pairing Disconnect asked to end, still listed, is no proof that the phone is linked", async () => {
  const w = world([row("a", "A", 2), row("z", "Z", 1)]);
  const m = w.start();
  w.before = async (id) => { if (id === "z") throw noAnswer(); };
  expect(await m.unpair()).toMatch(UNCONFIRMED);
  await m.startPairing({ force: true });
  expect(m.status()).toMatchObject({ pairedPhoneId: "Z", disconnectUnconfirmed: true });
  w.before = async () => {};
  expect(await m.unpair()).toBeNull();
  expect(m.status()).toMatchObject({ paired: false, disconnectUnconfirmed: false });
});

describe("signing out while the revoke is on its way", () => {
  for (const [name, end] of [["done", async () => {}], ["lost", async () => { throw noAnswer(); }]] as const) {
    it(`${name}: nothing of the pairing comes back, nor an error`, async () => {
      const w = world();
      const m = w.start();
      const g = gate();
      w.after = async () => { await g.shut; w.rows.push(row("b", "B", 5)); await end(); };
      const press = m.unpair();
      await soon();
      m.signOut();
      g.open();
      await press;
      expect(m.status()).toMatchObject({ signedIn: false, paired: false, disconnectUnconfirmed: false, error: null });
      expect(loadAccountState()).toBeNull();
      expect(w.linked).toEqual([]);
      expect(w.live()).toEqual(["B"]);
    });
  }

  it("and in again before it arrived: the pairing the sign-in found is cleared when it ends", async () => {
    const w = world();
    const m = w.start();
    const g = gate();
    w.before = () => g.shut;
    const press = m.unpair();
    await soon();
    m.signOut();
    await m.startLogin();
    expect(m.status().paired).toBe(true);
    g.open();
    expect(await press).toBeNull();
    expect(m.status()).toMatchObject({ signedIn: true, paired: false, disconnectUnconfirmed: false });
  });

  it("and in again, then a restart: still not confirmed", async () => {
    const w = world();
    const m = w.start();
    w.before = never;
    void m.unpair();
    await soon();
    m.signOut();
    await m.startLogin();
    w.rows[0].revoked = true; // it arrives, and the app ends before the answer does
    expect(w.start().status()).toMatchObject({ paired: true, disconnectUnconfirmed: true });
  });

  it("and in to another account: neither the Disconnect nor a pairing screen of the old one changes it", async () => {
    const w = world();
    const m = w.start();
    const g = gate();
    w.delivery = () => g.shut;
    const pairing = m.startPairing({ force: true }); // its list has a phone of the old account
    w.rows.push(row("b", "B", 5));
    await soon();
    w.delivery = async () => {};
    w.before = () => g.shut;
    const press = m.unpair();
    await soon();
    m.signOut();
    w.account = { token: "OTHER", deviceId: "d2" };
    await m.startLogin();
    g.open();
    await Promise.all([pairing, press]);
    expect(m.status()).toMatchObject({ signedIn: true, deviceId: "d2", paired: false, error: null });
    expect(w.linked).toEqual([]);
    updateAccountState({ pairedPhoneId: "Q" });
    expect(m.status()).toMatchObject({ pairedPhoneId: "Q", disconnectUnconfirmed: false });
  });
});
