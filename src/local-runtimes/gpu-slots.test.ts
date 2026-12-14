// The local GPU's model-call slots: the owner's chat first, a build's work
// behind it, a call in flight never cut (owner, 2026-12-14).
import { afterEach, describe, expect, it } from "vitest";
import { _resetModelSlotsForTests, gateKey, localJobSeats, modelCallerInScope, runAsModelCaller, takeModelSlot, workSeats } from "./gpu-slots.js";

const LOCAL = "http://127.0.0.1:11434";
const take = (caller: "chat" | "work", slots = 1, signal?: AbortSignal, onWait?: () => void) =>
  takeModelSlot({ baseUrl: LOCAL, slots, caller, signal, onWait });

afterEach(() => _resetModelSlotsForTests());

describe("one slot", () => {
  it("a chat that arrives while a worker's call runs goes next: before any work call that was waiting", async () => {
    const order: string[] = [];
    const worker = await take("work");
    const queuedWork = take("work").then((r) => { order.push("work"); return r; });
    let waited = false;
    const chat = take("chat", 1, undefined, () => { waited = true; }).then((r) => { order.push("chat"); return r; });
    expect(waited).toBe(true);
    worker!();
    (await chat)!();
    (await queuedWork)!();
    expect(order).toEqual(["chat", "work"]);
  });

  it("no new work call starts while the chat waits, and the call in flight is never cut", async () => {
    const worker = await take("work");
    const chat = take("chat");
    let late = false;
    const lateWork = take("work").then((r) => { late = true; return r; });
    await Promise.resolve();
    expect(late).toBe(false);
    worker!();
    const chatSlot = await chat;
    await Promise.resolve();
    expect(late).toBe(false);
    chatSlot!();
    (await lateWork)!();
    expect(late).toBe(true);
  });

  it("Stop while waiting sends nothing and leaves the queue as it was", async () => {
    const worker = await take("work");
    const stop = new AbortController();
    const chat = take("chat", 1, stop.signal);
    stop.abort();
    expect(await chat).toBeNull();
    worker!();
    const next = await take("work");
    expect(next).not.toBeNull();
    next!();
  });
});

describe("two or more slots", () => {
  it("the chat keeps one of its own: work uses the rest, and the chat never waits for it", async () => {
    expect(workSeats(1)).toBe(1);
    expect(workSeats(2)).toBe(1);
    expect(workSeats(4)).toBe(3);
    const worker = await take("work", 2);
    let workWaited = false;
    const second = take("work", 2, undefined, () => { workWaited = true; });
    expect(workWaited).toBe(true);
    let chatWaited = false;
    const chat = await take("chat", 2, undefined, () => { chatWaited = true; });
    expect(chatWaited).toBe(false);
    chat!();
    worker!();
    (await second)!();
  });

  it("local build jobs: one, or two once the runtime has room for two beside the chat, never more", async () => {
    expect(localJobSeats()).toBe(1);
    (await take("work", 3))!();
    expect(localJobSeats()).toBe(2);
    (await take("work", 8))!();
    expect(localJobSeats()).toBe(2);
  });
});

describe("who is calling", () => {
  it("is the scope the op was launched in; outside any, work", () => {
    expect(modelCallerInScope()).toBe("work");
    expect(runAsModelCaller("chat", () => modelCallerInScope())).toBe("chat");
    expect(runAsModelCaller("chat", () => runAsModelCaller("work", () => modelCallerInScope()))).toBe("work");
  });

  it("every runtime on this machine shares one gate; another machine's endpoint has its own", () => {
    expect(gateKey("http://127.0.0.1:11434")).toBe(gateKey("http://localhost:1234/v1"));
    expect(gateKey("http://192.168.1.20:11434")).toBe("http://192.168.1.20:11434");
  });
});
