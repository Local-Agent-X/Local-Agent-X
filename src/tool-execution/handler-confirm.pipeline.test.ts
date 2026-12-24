// Handler mode's question before a step that sends, buys or deletes, through
// the one tool entry (executeToolCalls): the settings and the turn's surface
// are set the way the app sets them, and only the `computer` tool's body is a
// stub, so nothing here touches the mouse or keyboard. drive-approval.test.ts
// covers the approval phase on its own.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { DRIVE_ORB_SURFACE, noteMessageSurface, resetTurnSurfaces, startTurnSurface } from "../drive-mode/turn-surface.js";
import { SecurityLayer } from "../security/index.js";
import { applySettings } from "../settings-apply.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const WINDOW = undefined;
const BUY = { action: "click", control: "Buy now" };

let dir: string;
let security: SecurityLayer;
let session: string;
let ran: string[];
let seq = 0;

const computer: ToolDefinition = {
  name: "computer",
  description: "stub",
  parameters: { type: "object", properties: {} },
  execute: async (args) => { ran.push(String(args.control ?? args.keys)); return { content: "Done" }; },
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "handler-confirm-"));
  security = new SecurityLayer(join(dir, "workspace"), "common");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
  ran = [];
  await applySettings({ enableComputerControl: true, handlerAsksFirst: true });
});
afterEach(() => {
  clearSessionProfile(session);
  resetTurnSurfaces();
});

/** Start a turn in a new chat with a message from `surface`. The profile runs
 *  computer calls without a card, so a card here is Handler mode's question. */
function startTurn(prefix: string, surface: string | undefined): void {
  session = `${prefix}handler-confirm-${++seq}`;
  setSessionProfile(session, "Autonomous");
  noteMessageSurface(session, surface);
  startTurnSurface(session);
}

/** Make the call, answering any question with `yes`; `ranWhenAsked` is how
 *  many steps had already run each time the user was asked. */
async function act(args: Record<string, unknown>, yes: boolean) {
  const questions: string[] = [];
  const ranWhenAsked: number[] = [];
  const result = await dispatchOne({ id: `step-${++seq}`, name: "computer", args }, {
    toolMap: new Map([["computer", computer]]), security, sessionId: session, callContext: "local",
    onEvent: (e: ServerEvent) => {
      if (e.type !== "approval_requested") return;
      questions.push(e.context);
      ranWhenAsked.push(ran.length);
      getApprovalManager().resolveApproval(e.approvalId, yes);
    },
  });
  return { result, questions, ranWhenAsked };
}

async function expectRunsUnasked(args: Record<string, unknown>): Promise<void> {
  const { result, questions } = await act(args, false);
  expect(result.status ?? "ok", result.content).toBe("ok");
  expect(questions).toEqual([]);
  expect(ran).toHaveLength(1);
}

describe("a Handler mode step that sends, buys or deletes", () => {
  it.each([
    ["buys, by the button's name", "drive-", BUY, /buy now/i],
    ["deletes, by the button's name", "drive-", { action: "click", control: "Delete" }, /delete/i],
    ["sends, by the model's word for it", "drive-", { action: "press", keys: ["ctrl", "enter"], commits: "send the email to Sam" }, /send the email to sam/i],
    ["buys, in an ordinary chat the orb is continuing", "chat-", BUY, /buy now/i],
  ])("%s: asks first, does not run on a no, runs on a yes", async (_what, prefix, args, question) => {
    startTurn(prefix, DRIVE_ORB_SURFACE);
    const declined = await act(args, false);
    expect(declined.questions).toHaveLength(1);
    expect(declined.questions[0]).toMatch(question);
    expect(declined.result.status).toBe("declined");
    expect(ran).toEqual([]);

    startTurn(prefix, DRIVE_ORB_SURFACE);
    const approved = await act(args, true);
    expect(approved.questions).toHaveLength(1);
    expect(approved.ranWhenAsked).toEqual([0]);
    expect(approved.result.status ?? "ok", approved.result.content).toBe("ok");
    expect(ran).toHaveLength(1);
  });

  it("runs on the spoken command alone once the user turns the question off", async () => {
    await applySettings({ handlerAsksFirst: false });
    startTurn("drive-", DRIVE_ORB_SURFACE);
    await expectRunsUnasked(BUY);
  });
});

describe("calls Handler mode's question does not hold", () => {
  it("a step that commits nothing", async () => {
    startTurn("drive-", DRIVE_ORB_SURFACE);
    await expectRunsUnasked({ action: "click", control: "Bold" });
  });

  it.each([
    ["an ordinary chat", "chat-"],
    ["a drive chat's turn typed in the window", "drive-"],
  ])("the same click in %s", async (_where, prefix) => {
    startTurn(prefix, WINDOW);
    await expectRunsUnasked(BUY);
  });
});
