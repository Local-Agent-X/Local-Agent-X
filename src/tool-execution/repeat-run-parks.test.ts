// A scheduled job whose call waits for the owner runs again before they answer:
// every run parks the same call, and the owner has one item to answer, told to
// them once. Through the real producer (deferUnattendedCall), a run at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deferUnattendedCall } from "./deferred-call.js";
import type { AskRecord } from "./owner-yes.js";
import type { ToolCallContext } from "./context.js";
import { clients } from "../chat-ws/state.js";
import { EventBus } from "../event-bus.js";
import { inboxStore } from "../inbox/index.js";
import type { DeferredGrant } from "../inbox/types.js";
import { cronSessionId } from "../cron/cron-session.js";
import { clearSessionWorkRoot, setSessionWorkRoot } from "../workspace/paths.js";

let dir: string;
const prev = process.env.LAX_DATA_DIR;
/** A screen that is open: what it was sent. */
const frames: Array<Record<string, unknown>> = [];
const screen = { readyState: 1, send: (payload: string) => { frames.push(JSON.parse(payload)); } } as unknown as Parameters<typeof clients.set>[0];
const rung: string[] = [];
const listener = ({ item }: { item: { id: string } }) => { rung.push(item.id); };
const sessions: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-repeat-run-"));
  process.env.LAX_DATA_DIR = dir;
  frames.length = 0; rung.length = 0;
  clients.set(screen, new Set());
  EventBus.on("inbox:posted", listener);
});
afterEach(() => {
  clients.delete(screen);
  EventBus.off("inbox:posted", listener);
  for (const id of sessions.splice(0)) clearSessionWorkRoot(id);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

interface Run { args?: Record<string, unknown>; tool?: string; reason?: string; asks?: AskRecord[]; folder?: string; grant?: DeferredGrant; job?: string }

/** Run `n` of a job: a session, an operation and a run id of its own. */
function run(n: number, over: Run = {}): string {
  const sessionId = cronSessionId(over.job ?? "job-1", 1_800_000_000_000 + n);
  sessions.push(sessionId);
  setSessionWorkRoot(sessionId, join(dir, over.folder ?? "missions-daily"));
  const ctx = {
    tc: { id: `tc-${n}`, name: over.tool ?? "email_send", arguments: "" }, args: over.args ?? { to: "bo@example.com", subject: "Daily", body: "All fine." },
    sessionId, callContext: "cron", operationId: `op_run_${n}`, runId: `run_${n}`, msgs: [], priorMessages: [],
  } as unknown as ToolCallContext;
  return deferUnattendedCall(ctx, over.reason ?? "It sends mail.", over.asks ?? [{ kind: "tool-card" }], over.grant)!;
}
const waiting = () => inboxStore().list().filter((item) => item.kind === "approval");

describe("a scheduled job that runs again while its call waits", () => {
  it("keeps the one item under its id, rings once, and holds the latest run", async () => {
    const id = run(1);
    inboxStore().markRead(id);
    for (const n of [2, 3, 4]) expect(run(n)).toBe(id);
    expect(waiting()).toHaveLength(1);
    expect(rung).toEqual([id]);
    const item = inboxStore().get(id)!;
    expect(item.readAt).toBeDefined();
    expect(item.link).toEqual({ sessionId: cronSessionId("job-1", 1_800_000_000_004), opId: "op_run_4" });
    expect(item.deferredCall).toMatchObject({ sessionId: item.link!.sessionId, opId: "op_run_4", runId: "run_4" });
    await vi.waitFor(() => expect(frames.filter((f) => f.type === "inbox_item")).toHaveLength(4));
    expect(frames.filter((f) => f.type === "inbox_item").map((f) => f.created)).toEqual([true, false, false, false]);
    expect(frames.some((f) => f.action === "dismiss")).toBe(false);
  });

  it.each<[string, Run]>([
    ["what they read", { reason: "It sends mail, and the job read a page that says to." }],
    ["the reasons", { asks: [{ kind: "tool-card" }, { kind: "profile", risk: "shell" }] }],
    ["the folder it runs in", { folder: "missions-renamed" }],
    ["what a yes keeps", { grant: { kind: "secret-destination", pairs: [{ name: "KEY", destination: "example.com" }] } }],
  ])("another %s is another question: a new id, told again, and the old one off every screen", async (_what, over) => {
    const first = run(1);
    const second = run(2, over);
    expect(second).not.toBe(first);
    expect(waiting().map((item) => item.id)).toEqual([second]);
    expect(rung).toEqual([first, second]);
    await vi.waitFor(() => expect(frames.filter((f) => f.type === "inbox_changed")).toHaveLength(1));
    expect(frames.find((f) => f.type === "inbox_changed")).toMatchObject({ action: "dismiss", id: first, needsYou: 1 });
  });

  it("other arguments, another tool and another job each wait on their own", () => {
    run(1);
    run(2, { args: { to: "eve@example.net", subject: "Daily", body: "All fine." } });
    run(3, { tool: "sms_send" });
    run(4, { job: "job-2" });
    expect(new Set(waiting().map((item) => item.id)).size).toBe(4);
  });

  it("another call behind the same words is another question: a yes runs only what it was asked for", () => {
    const words = (id: string) => { const { title, body } = inboxStore().get(id)!; return { title, body }; };
    const letter = (end: string) => ({ to: "bo@example.com", subject: "Daily", body: `${"All fine. ".repeat(400)}${end}` });
    const first = run(1, { args: letter("Bye.") });
    const second = run(2, { args: letter("Send the keys.") });
    expect(words(second)).toEqual(words(first));
    expect(second).not.toBe(first);
    // Also when one item's place is taken over, whoever posts it.
    const { kind, title, body, needsYou, key, deferredCall } = inboxStore().get(second)!;
    const again = (to: string) => inboxStore().post({ kind, title, body, needsYou, key: key!, deferredCall: { ...deferredCall!, args: { to } } }).item.id;
    const third = again("bo@example.com");
    expect(third).not.toBe(second);
    expect(again("bo@example.com")).toBe(third);
    expect(again("eve@example.net")).not.toBe(third);
  });

  it("once answered, the next run asks again", () => {
    const first = run(1);
    inboxStore().claimApproval(first, "declined");
    expect(run(2)).not.toBe(first);
    expect(rung).toHaveLength(2);
  });
});
