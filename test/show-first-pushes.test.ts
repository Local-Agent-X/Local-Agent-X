// After "here's the post, OK to send?" the app itself speaks next, in the
// user's place: "Continue with the next incomplete step now, don't stop until
// every step is done". Read as the yes, it sent what the user had asked to see
// first (2026-12-28). So whatever moves an agent on without a word from the
// user says it is not their yes: every nudge at the one place all are written,
// and every message the app starts a chat's turn with, listed here.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-show-first-pushes-"));

import { cutOffContinueMessage } from "../src/auto-build/continue-cut-off-turn.js";
import { appendNudgeAsUserMessage } from "../src/canonical-loop/turn-loop/nudges.js";
import { readOpMessages } from "../src/canonical-loop/store.js";
import { NOTE_IS_NOT_THEIR_YES } from "../src/harness-text.js";
import { opReportMessage } from "../src/ops/op-report-wake.js";
import { resumeMessage } from "../src/tools/browser-tools/human-check-handoff.js";
import { RESUME_AFTER_HOLD } from "../src/tools/browser-tools/user-hold-gate.js";

const sources = readdirSync("src", { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.includes(".test"))
  .map((e) => relative(".", join(e.parentPath, e.name)).replace(/\\/g, "/"));
const codeOf = (file: string) => readFileSync(file, "utf-8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");

describe("a nudge is not the user's yes", () => {
  it("says so in the row the model reads, whatever the nudge", () => {
    const push = "Continue with the next incomplete step now: don't stop until every step is done.";
    expect(appendNudgeAsUserMessage("op_show_first", 1, push, { name: "open-steps", reason: "open-steps", outcome: "nudge" })).toBe(true);
    expect((readOpMessages("op_show_first")[0].content as { text: string }).text).toBe(`${push}\n\n${NOTE_IS_NOT_THEIR_YES}`);
  });

  it("and no other code writes one", () => {
    expect(sources.filter((file) => /content: .*kind: "nudge"/.test(codeOf(file)))).toEqual(["src/canonical-loop/turn-loop/nudges.ts"]);
  });

  it("is about what they asked to see or hear, and leaves the rest to go on", () => {
    expect(NOTE_IS_NOT_THEIR_YES).toMatch(/^This note comes from the app, not the user\./);
    expect(NOTE_IS_NOT_THEIR_YES).toContain("If they asked to see or hear something before it goes out, that still waits for their own answer. Otherwise carry on.");
  });

  it("and does not take back a message's own word on when to stop", () => {
    const carryOn = (text: string) => text.indexOf("Otherwise carry on.");
    const cutOff = cutOffContinueMessage({ code: "e", message: "m" }, ["Publish the post"], 1);
    expect(carryOn(cutOff)).toBeGreaterThan(0);
    expect(carryOn(cutOff)).toBeLessThan(cutOff.indexOf("If the same error comes back"));
    const check = resumeMessage("shop.test");
    expect(carryOn(check)).toBeGreaterThan(0);
    expect(carryOn(check)).toBeLessThan(check.indexOf("If the check is back, say so in one line and stop."));
  });
});

/** Every place that starts a chat's turn with the app's own words. */
const MESSAGES: Record<string, { text: string } | { needsNone: string }> = {
  "src/ops/op-report-wake.ts": { text: opReportMessage([{ opId: "o", task: "write the post", status: "completed" }], ["Publish the post"]) },
  "src/auto-build/continue-cut-off-turn.ts": { text: cutOffContinueMessage({ code: "e", message: "m" }, ["Publish the post"], 1) },
  "src/tools/browser-tools/human-check-handoff.ts": { text: resumeMessage("shop.test") },
  "src/tools/browser-tools/user-hold-gate.ts": { text: RESUME_AFTER_HOLD },
  "src/routes/chat/run-chat-turn/slash-interceptors.ts": { needsNone: "it carries the user's own yes: they typed /approve" },
  "src/auto-build/advisor/lead-chat.ts": { needsNone: "a build's question to its lead, answered with one named tool" },
  "src/agency/orchestrator-wake.ts": { needsNone: "a project's events, settled with work_note; it says to start nothing nobody asked for" },
};

describe("a turn the app starts is not the user's yes", () => {
  it("each place that starts one is on the list", () => {
    const starts = sources.filter((file) => /sendAppMessageWhenIdle\(|\bhandler\(role\.sessionId/.test(codeOf(file)) && file !== "src/chat-ws/app-message.ts");
    expect(starts.sort()).toEqual(Object.keys(MESSAGES).sort());
  });

  it.each(Object.entries(MESSAGES))("%s", (_file, message) => {
    if ("text" in message) expect(message.text).toContain(NOTE_IS_NOT_THEIR_YES);
  });
});
