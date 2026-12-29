// Which sentence anyone but the owner gets for a failed model call, and that
// every error a chat turn sends has one. A canonical `error` event can't be
// written without it (ErrorEventBody, checked by the compiler); a turn's own
// error events can, since the owner's screens are sent them too.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { refusalError } from "../adapters/model-stop.js";
import { othersWords, REFUSED_TO_OTHERS, TROUBLE_TO_OTHERS, UNREACHABLE_TO_OTHERS } from "./others-words.js";

describe("the words for others", () => {
  it.each(["refusal", "content_filter", "SAFETY", "PROHIBITED_CONTENT"])("a model's own no (%s) says to rephrase", (stop) => {
    expect(othersWords(refusalError(stop)!)).toBe(REFUSED_TO_OTHERS);
  });
  it("so does a request the provider's filter turned away", () => {
    expect(othersWords({ message: "content_filter: blocked", statusCode: 400 })).toBe(REFUSED_TO_OTHERS);
  });
  it("a server not reached, and anything else, say that", () => {
    expect(othersWords({ message: "fetch failed", unreachable: true })).toBe(UNREACHABLE_TO_OTHERS);
    expect(othersWords({ message: "fetch failed", refusedOnLoopback: true })).toBe(UNREACHABLE_TO_OTHERS);
    expect(othersWords({ code: "http_400", message: "bad request" })).toBe(TROUBLE_TO_OTHERS);
  });
  it("the refusal sends nobody to a setting that isn't theirs", () => {
    expect(REFUSED_TO_OTHERS).not.toMatch(/another model|stop reason/);
  });
});

it("every error a chat turn sends carries them", () => {
  const src = resolve(import.meta.dirname, "../..");
  const inDir = (dir: string) => readdirSync(join(src, dir)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `${dir}/${f}`);
  const files = ["canonical-loop/chat-runner.ts", "routes/chat/delegation-handoff.ts", ...inDir("canonical-loop/chat-runner"), ...inDir("routes/chat/run-chat-turn")];
  const sent = files.flatMap((file) => [...readFileSync(join(src, file), "utf8").matchAll(/\{\s*type: "error",[\s\S]*?\}\s*(?:\)|;)/g)].map((m) => `${file}: ${m[0]}`));
  expect(sent.length).toBeGreaterThanOrEqual(6);
  expect(sent.filter((event) => !/othersMessage|\.\.\.shownError\(/.test(event))).toEqual([]);
});
