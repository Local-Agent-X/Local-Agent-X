// A restart while an approved call runs: the user hears that it may or may
// not have run, once, and nothing runs it again.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveInboxItem, inboxApprovalRequest } from "./approvals.js";
import { inboxStore, toInboxView } from "./index.js";
import { reportInterruptedApprovals } from "./interrupted.js";
import type { DeferredCallRecord } from "./types.js";

const prev = process.env.LAX_DATA_DIR;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-interrupted-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const CALL: DeferredCallRecord = { toolName: "email_send", args: { to: "a@example.test" }, callContext: "cron", reason: "asks", jobLabel: "Nightly", sessionId: "cron-nightly-1" };
const parked = () => inboxApprovalRequest(CALL)!.id;
const told = () => inboxStore().list().filter((item) => item.kind === "job");
/** Approved, and never heard of again: its process is gone. */
function cutOff(id: string): void {
  void approveInboxItem(id, { hasTool: () => true, run: () => new Promise(() => {}) });
  expect(inboxStore().get(id)?.runningIn).toMatch(new RegExp(`^${process.pid}:`));
}

describe("an approved call whose process ended before it reported", () => {
  it("is reported at the next start as one that may have run, pinned, once, and not run", () => {
    const id = parked();
    cutOff(id);
    reportInterruptedApprovals(() => false);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toMatchObject({ needsYou: true, title: "Your approved email_send was interrupted", body: expect.stringContaining("may or may not have run") });
    inboxStore().dismiss(told()[0].id);
    reportInterruptedApprovals(() => false);
    expect(told()).toEqual([]);
    expect(inboxStore().get(id)?.runningIn).toBeUndefined();
    expect(inboxStore().list().filter((item) => item.kind === "approval" && item.resolvedAt === undefined)).toEqual([]);
  });

  it("is still reported when the same call has been parked again since", () => {
    cutOff(parked());
    parked();
    reportInterruptedApprovals(() => false);
    expect(told()).toHaveLength(1);
  });

  it("is left alone while the process that runs it lives", () => {
    cutOff(parked());
    reportInterruptedApprovals();
    expect(told()).toEqual([]);
  });

  it("says nothing of one that reported, or that waits again", async () => {
    const id = parked();
    await approveInboxItem(id, { hasTool: () => true, run: async () => ({ status: "ok", text: "sent" }) });
    const second = parked();
    await approveInboxItem(second, { hasTool: () => true, run: async () => ({ status: "blocked", text: "later", tryLater: "Try again in a minute." }) });
    for (const done of [id, second]) expect(inboxStore().get(done)?.runningIn).toBeUndefined();
    const before = inboxStore().list().length;
    reportInterruptedApprovals(() => false);
    expect(inboxStore().list()).toHaveLength(before);
  });

  it("keeps a result that was saved when only the note of its run was left", () => {
    const id = parked();
    cutOff(id);
    inboxStore().post({ kind: "job", title: "Your approved email_send call ran", body: "sent", needsYou: false, key: `approval-result:${id}` });
    reportInterruptedApprovals(() => false);
    expect(told().map((item) => item.title)).toEqual(["Your approved email_send call ran"]);
  });

  it("the process never leaves the server", () => {
    const id = parked();
    cutOff(id);
    expect(toInboxView(inboxStore().get(id)!)).not.toHaveProperty("runningIn");
  });
});
