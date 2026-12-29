// @vitest-environment happy-dom
//
// A message the app sent into a chat (a collab's brief, or the reports and
// claims record the starting chat writes the result from) is drawn as one line
// labelled App, with the whole text behind it (public/js/chat-app-message.js).
// What the user typed is never touched.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Collab } from "../src/agency/collab.js";
import { missingDisputesMessage, researchMessage, resultMessage, claimsRepairMessage } from "../src/agency/collab-messages.js";
import { opReportMessage } from "../src/ops/op-report-wake.js";
import { resumeMessage } from "../src/tools/browser-tools/human-check-handoff.js";
import { approvedRetryMessage } from "../src/routes/chat/run-chat-turn/slash-interceptors.js";
import { mockupEditsMessage, readMockupEdits, readMockupNotes, readMockupView } from "../src/app-runtime/mockup-edits.js";
import { leadPacket, buildCallPacket } from "../src/auto-build/advisor/lead-decisions.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../public/js/chat-app-message.js"), "utf8");
type Api = { summaryOf: (text: unknown) => string | null; hidden: (text: unknown) => boolean; apply: (node: HTMLElement, text: string, summary: string) => HTMLElement };
const api: Api = new Function(`${src}\nreturn laxAppMessage;`)();

const collab: Collab = {
  id: "collab-1", hostId: "host", hostTitle: "My (odd) chat", question: "Which battery?", steps: 3, depth: "standard", phase: "research", disputeRound: 1,
  state: "running", claims: [], startedAt: "2026-11-11T00:00:00.000Z",
  members: [
    { sessionId: "m1", provider: "anthropic", model: "opus", label: "opus", letter: "A", report: "REPORT" },
    { sessionId: "m2", provider: "xai", model: "grok", label: "grok", letter: "B", report: "REPORT" },
  ],
};

describe("a message the app sent", () => {
  it("is recognised from the messages a collab really sends, each with what it is", () => {
    expect(api.summaryOf(researchMessage(collab, collab.members[0]))).toBe("Collab: the brief for research");
    expect(api.summaryOf(claimsRepairMessage(collab))).toBe("Collab: the brief for research");
    expect(api.summaryOf(resultMessage(collab))).toBe("Collab finished: the models’ reports and the app’s record of their claims");
    expect(api.summaryOf(missingDisputesMessage(["A2"]))).toBe("A note from the app");
  });

  // A build that ended woke its chat with the app's instructions to the agent,
  // and the chat drew them as if the user had typed them (2026-11-22).
  it("is recognised from every other message the app sends, each with what it is", () => {
    expect(api.summaryOf(opReportMessage([{ opId: "op_1", task: "The build of label-check (run_build_plan)", status: "failed" }])))
      .toBe("Background work ended: the app asked the agent to report");
    expect(api.summaryOf(resumeMessage("console.firebase.google.com"))).toBe("Human check done: the app told the agent");
    expect(api.summaryOf(approvedRetryMessage("downloading the APK"))).toBe("Approved: the app told the agent to retry");
    const edited = (raw: unknown, notes: unknown) => mockupEditsMessage({ app: "shop", path: "p", view: readMockupView({}), edits: readMockupEdits(raw), notes: readMockupNotes(notes) });
    expect(api.summaryOf(edited([{ kind: "delete" }, { kind: "delete" }, { kind: "note", note: 3 }], { 3: "greener" }))).toBe("Mockup saved and sent, 2 edits. My notes: 1. greener");
    expect(api.summaryOf(edited([], {}))).toBe("Mockup saved and sent, no edits");
    // A kind of message added later is still the app's, never the user's.
    expect(api.summaryOf("(Sent by the app, not typed by the user: something new happened.)\nDo this.")).toBe("A note from the app");
  });

  it("leaves what the user typed alone, even when it starts with a bracket or mentions a collab", () => {
    for (const typed of ["hello", "(a thought) what about sodium?", "(Collab, research.) is what I want", "", null, 42]) {
      expect(api.summaryOf(typed), String(typed)).toBeNull();
    }
  });

  it("draws the row as one line labelled App, with the whole text behind it", () => {
    const node = document.createElement("div");
    node.className = "msg user";
    node.innerHTML = `<div class="msg-label">You</div><div class="msg-body">x</div>`;
    const text = "(Collab, challenge. Sent by the app, not typed by the user.)\n\n<b>not markup</b>";
    api.apply(node, text, api.summaryOf(text)!);
    expect(node.classList.contains("app-message")).toBe(true);
    expect(node.querySelector(".msg-label")!.textContent).toBe("App");
    expect(node.querySelector("summary")!.textContent).toBe("Collab: the brief for challenge");
    expect(node.querySelector("details")!.open).toBe(false);
    // The whole text is there, as text.
    expect(node.querySelector(".app-message-text")!.textContent).toBe(text);
    expect(node.querySelector(".app-message-text b")).toBeNull();
  });

  // The build lead is the chat that started the build: the owner follows the
  // build through what the lead says, and a build posts dozens of these
  // (2026-11-25).
  it("is not drawn at all when it is a build decision posted to the build's lead, and nothing else is hidden", () => {
    const situation = {
      chunk: { number: 4, title: "Scan", slice: "s", doneWhen: "d", scenarios: "4" }, totalChunks: 5, round: 2,
      finding: "f", workerReport: "STATUS: done", earlier: [], repeated: false, maxRounds: 8,
    };
    expect(api.hidden(leadPacket("bd-1", situation, true))).toBe(true);
    expect(api.hidden(buildCallPacket("bd-2", { kind: "set-aside-cap", title: "t", evidence: "e", answers: { continue: "c" }, chunkNumber: 4, totalChunks: 5 }, false))).toBe(true);
    expect(api.hidden(opReportMessage([{ opId: "op_1", task: "build", status: "completed" }]))).toBe(false);
    expect(api.hidden("(a build decision is waiting) I typed this")).toBe(false);
  });
});
