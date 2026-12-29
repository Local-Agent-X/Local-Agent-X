import { afterEach, expect, it } from "vitest";
import { acquireTurn, releaseTurn } from "./turn-lock.js";
import { joinLine } from "./turn-order.js";

const CHAT = "chat-in-line";
afterEach(() => releaseTurn(CHAT));
const settled = async (p: Promise<void>) => { let done = false; void p.then(() => { done = true; }); await new Promise((r) => setTimeout(r, 0)); return done; };

it("waits for the turns that had not started when it came in, until each gave its slot back", async () => {
  const first = joinLine(CHAT);
  const second = joinLine(CHAT);
  expect(await settled(first.ahead())).toBe(true);
  expect(await settled(second.ahead())).toBe(false);
  acquireTurn(CHAT, new AbortController());
  first.tookSlot();
  expect(await settled(second.ahead())).toBe(false);
  releaseTurn(CHAT);
  expect(await settled(second.ahead())).toBe(true);
  second.left();
});

it("does not wait for one that runs already, nor for one that never came", async () => {
  const running = joinLine(CHAT);
  acquireTurn(CHAT, new AbortController());
  running.tookSlot();
  const refused = joinLine(CHAT);
  const next = joinLine(CHAT);
  expect(await settled(refused.ahead())).toBe(true);
  expect(await settled(next.ahead())).toBe(false);
  refused.left();
  expect(await settled(next.ahead())).toBe(true);
  next.left();
});
