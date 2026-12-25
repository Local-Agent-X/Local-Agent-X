// Whether a message's owner still runs decides between a duplicate reply (a live
// owner read as gone) and a lost message (a dead one read as alive). The owner
// here is this test's parent process: a pid that is alive and is not our own.
// Only the OS start-time lookup is faked, so no case waits on a real one.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const os = vi.hoisted(() => ({ startOfPid: (): string => "started-now" }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFileSync: () => os.startOfPid(),
}));

const dataDir = mkdtempSync(join(tmpdir(), "lax-inbound-owner-"));
process.env.LAX_DATA_DIR = dataDir;
const store = await import("./inbound-delivery-store.js");
const { opDir } = await import("../ops/event-log.js");
const { currentProcessIncarnation } = await import("../persistence/process-incarnation.js");

const OTHER_LIVE_PID = process.ppid;
const DEAD_PID = 2 ** 31 - 2;
const OWNER_ID = "the-process-that-claimed-it";

beforeEach(() => { os.startOfPid = () => "started-now"; });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => {
  delete process.env.LAX_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

let next = 0;
/** A message claimed by the owner `fields` describes, with the marker file an older version kept beside it. */
function messageOwnedBy(fields: { ownerPid: number; ownerIncarnation?: string }, marker: string | null = OWNER_ID) {
  const deliveryId = `message:${++next}`;
  const request = { from: "1555", name: "Sam", text: "hi", sessionId: "wa-1", deliveryId };
  const input = { channel: "whatsapp" as const, deliveryId, sessionId: "wa-1", text: "hi", request };
  const claimed = store.claimInboundDelivery(input);
  if (!claimed.acquired) throw new Error("claim expected");
  const path = join(opDir(claimed.claim.receiptId), "inbound-delivery.json");
  const { ownerIncarnation: _ours, ...receipt } = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...receipt, ownerId: OWNER_ID, ...fields }));
  const markers = opDir("op_inbound_owners");
  mkdirSync(markers, { recursive: true });
  const markerPath = join(markers, `${fields.ownerPid}.owner`);
  rmSync(markerPath, { force: true });
  if (marker !== null) writeFileSync(markerPath, marker);
  return { input, request };
}

function expectStillOwned({ input, request }: ReturnType<typeof messageOwnedBy>) {
  expect(store.listRecoverableInboundRequests("whatsapp")).not.toContainEqual(request);
  expect(store.claimInboundDelivery(input)).toEqual({ acquired: false, reason: "in_progress" });
}

function expectRecoverable({ input, request }: ReturnType<typeof messageOwnedBy>) {
  expect(store.listRecoverableInboundRequests("whatsapp")).toContainEqual(request);
  expect(store.claimInboundDelivery(input)).toMatchObject({ acquired: true, mode: "execute" });
}

describe("whether an inbound message's owner still runs", () => {
  it("recovers a crashed owner's message when another program now has its pid", () => {
    expectRecoverable(messageOwnedBy({ ownerPid: OTHER_LIVE_PID, ownerIncarnation: `${OTHER_LIVE_PID}:started-earlier` }));
  });

  it("leaves a live owner's message alone, marker file or not", () => {
    const live = { ownerPid: OTHER_LIVE_PID, ownerIncarnation: `${OTHER_LIVE_PID}:started-now` };
    expectStillOwned(messageOwnedBy(live));
    expectStillOwned(messageOwnedBy(live, null));
  });

  it("leaves the message alone when the owner's start time cannot be read", () => {
    os.startOfPid = () => { throw new Error("lookup timed out"); };
    expectStillOwned(messageOwnedBy({ ownerPid: OTHER_LIVE_PID, ownerIncarnation: `${OTHER_LIVE_PID}:started-earlier` }));
  });

  it("leaves the message alone when the owner may not be signalled", () => {
    const message = messageOwnedBy({ ownerPid: OTHER_LIVE_PID, ownerIncarnation: `${OTHER_LIVE_PID}:started-now` });
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    expectStillOwned(message);
  });

  it("recovers a message whose owner is gone or was released", () => {
    expectRecoverable(messageOwnedBy({ ownerPid: DEAD_PID, ownerIncarnation: `${DEAD_PID}:started-now` }));
    expectRecoverable(messageOwnedBy({ ownerPid: 0 }));
    expectRecoverable(messageOwnedBy({ ownerPid: -5 }));
  });

  describe("a receipt written before the owner's start time was kept", () => {
    it("is still read, and judged by its pid alone", () => {
      expectStillOwned(messageOwnedBy({ ownerPid: OTHER_LIVE_PID }));
      expectRecoverable(messageOwnedBy({ ownerPid: DEAD_PID }));
    });

    it("is recovered when this process now has the crashed owner's pid", () => {
      expectRecoverable(messageOwnedBy({ ownerPid: process.pid }));
    });
  });

  it("keeps the owner's start time in the receipt and writes no marker file", () => {
    rmSync(opDir("op_inbound_owners"), { recursive: true, force: true });
    const claimed = store.claimInboundDelivery({ channel: "telegram", deliveryId: "update:1", sessionId: "tg-1", text: "hi" });
    if (!claimed.acquired) throw new Error("claim expected");
    const dir = opDir(claimed.claim.receiptId);
    expect(JSON.parse(readFileSync(join(dir, "inbound-delivery.json"), "utf8")))
      .toMatchObject({ schemaVersion: 2, ownerPid: process.pid, ownerIncarnation: currentProcessIncarnation() });
    expect(readdirSync(opDir("op_inbound_owners"))).toEqual([]);
  });
});
