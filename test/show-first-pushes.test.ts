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
import { directiveFire, firedResultFire } from "../src/canonical-loop/turn-loop/guard-fire.js";
import { appendNudgeAsUserMessage } from "../src/canonical-loop/turn-loop/nudges.js";
import { readOpMessages } from "../src/canonical-loop/store.js";
import { NOTE_IS_NOT_THEIR_YES, noteIsNotTheirYes, type NoteLeadsTo } from "../src/harness-text.js";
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
    expect(appendNudgeAsUserMessage("op_show_first", 1, push, { name: "open-steps", reason: "open-steps", outcome: "nudge", next: "carry-on" })).toBe(true);
    expect((readOpMessages("op_show_first")[0].content as { text: string }).text).toBe(`${push}\n\n${NOTE_IS_NOT_THEIR_YES} Otherwise carry on.`);
  });

  it("and no other code writes one", () => {
    expect(sources.filter((file) => /content: .*kind: "nudge"/.test(codeOf(file)))).toEqual(["src/canonical-loop/turn-loop/nudges.ts"]);
  });

  it("is about what they asked to see or hear, and leaves the rest to go on", () => {
    expect(NOTE_IS_NOT_THEIR_YES).toMatch(/^This note comes from the app, not the user\./);
    expect(NOTE_IS_NOT_THEIR_YES).toContain("If they asked to see or hear something before it goes out, that still waits for their own answer.");
    expect(noteIsNotTheirYes("carry-on")).toMatch(/ Otherwise carry on\.$/);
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

// The closing words are the last the model reads. "Write your final answer now"
// closed with "Otherwise carry on." asks for the two opposite things.
describe("a nudge closes with what it asks for", () => {
  /** What each nudge leaves the agent to do, by file, in the order they stand. */
  const LEADS_TO: Record<string, NoteLeadsTo[]> = {
    "middlewares/answer-before-ceiling.ts": ["finish"],
    "middlewares/budget-ladder.ts": ["finish", "either"],
    "middlewares/dead-end.ts": ["carry-on"],
    "middlewares/deliverable-first.ts": ["carry-on"],
    "middlewares/external-change-diff.ts": ["carry-on"],
    "middlewares/keep-user-posted.ts": ["carry-on", "carry-on", "carry-on"],
    "middlewares/loop-detection.ts": ["either", "either", "carry-on", "either"],
    "middlewares/mid-turn-stale.ts": ["either"],
    "middlewares/open-steps.ts": ["carry-on", "either", "either", "either"],
    "middlewares/post-edit-diagnostics.ts": ["carry-on"],
    "middlewares/premature-completion.ts": ["either"],
    "middlewares/repeat-failure.ts": ["either"],
    "middlewares/repeat-output.ts": ["either"],
    "middlewares/strategy-pivot.ts": ["carry-on"],
    "middlewares/thrash-guard.ts": ["finish"],
    "middlewares/verify-gate.ts": ["either", "either"],
    "turn-loop/adapter-throw-recovery.ts": ["carry-on"],
    "turn-loop/cut-off-turn.ts": ["carry-on"],
    "turn-loop/decide-outcome-gate-evidence.ts": ["either"],
    "turn-loop/decide-outcome-gates.ts": ["carry-on", "either", "either", "either", "either"],
    "turn-loop/decide-outcome-verify-gates.ts": ["either", "either"],
    "turn-loop/empty-turn-termination.ts": ["either", "either", "either", "either"],
    "turn-loop/malformed-tool-call.ts": ["carry-on"],
    "turn-loop/nudges.ts": ["carry-on"],
    "turn-loop/tool-failure-summary.ts": ["either"],
  };

  it("each one says which, and a new one is decided here", () => {
    const stated = Object.fromEntries(sources
      .map((file) => [file.replace("src/canonical-loop/", ""), [...codeOf(file).matchAll(/next: "([a-z-]+)"|deliver\(name, ctx, note, "([a-z-]+)"\)/g)].map((m) => m[1] ?? m[2])] as const)
      .filter(([file, next]) => /^(middlewares|turn-loop)\//.test(file) && next.length > 0));
    expect(stated).toEqual(LEADS_TO);
  });

  it.each([
    ["carry-on", /own answer\. Otherwise carry on\.$/],
    ["finish", /own answer\. Otherwise finish as it says\.$/],
    ["either", /own answer\.$/],
  ] as const)("%s", (next, ending) => {
    const op = `op_leads_${next}`;
    appendNudgeAsUserMessage(op, 1, "Do it.", { name: "g", reason: "r", outcome: "nudge", next });
    expect((readOpMessages(op)[0].content as { text: string }).text).toMatch(ending);
  });

  it("the middlewares' own word reaches the row, before a turn and after one", () => {
    const nudge = { kind: "nudge" as const, message: "Write your final answer now.", reason: "r", firedBy: "g", next: "finish" as const };
    appendNudgeAsUserMessage("op_leads_before", 1, nudge.message, firedResultFire(nudge));
    appendNudgeAsUserMessage("op_leads_after", 1, nudge.message, directiveFire(nudge));
    for (const op of ["op_leads_before", "op_leads_after"]) {
      expect((readOpMessages(op)[0].content as { text: string }).text).toMatch(/Otherwise finish as it says\.$/);
    }
  });

  it("a message with its own word on when to stop does not end on \"carry on\"", () => {
    expect(opReportMessage([{ opId: "o", task: "t", status: "completed" }], [])).not.toContain("carry on");
    expect(RESUME_AFTER_HOLD).not.toMatch(/carry on\.$/);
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
