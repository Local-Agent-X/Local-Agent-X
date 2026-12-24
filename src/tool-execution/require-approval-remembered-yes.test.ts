// "Always for this session" answers later matching calls, but never a card a
// safety gate asked for. Real pipeline (executeToolCalls), real approval
// manager, real gates; only email_send's body, and what makes it ask for the
// user (confirmWithUser), are stubs.
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getApprovalManager } from "../approval-manager.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { SecurityLayer } from "../security/index.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const SESSION = "chat-remembered-yes-test";
const GATE_REASON = "This message repeats one already sent to this person.";

type Card = Extract<ServerEvent, { type: "approval_requested" }>;
type Answer = "always" | "yes" | "no";

const prevKey = process.env.LAX_AUDIT_KEY;
let dir: string;
let security: SecurityLayer;
let sent: string[];
let seq = 0;

const emailSend: ToolDefinition = {
  name: "email_send",
  description: "stub",
  parameters: { type: "object", properties: {} },
  confirmWithUser: async (args) => (String(args.subject).startsWith("Repeat") ? GATE_REASON : null),
  execute: async (args) => { sent.push(String(args.subject)); return { content: "Email sent" }; },
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "remembered-yes-"));
  process.env.LAX_AUDIT_KEY = "test-remembered-yes-key-0123456789";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
  security = new SecurityLayer(join(dir, "workspace"), "common");
  // A send asks under this profile, so there is a card to answer "always" to.
  setSessionProfile(SESSION, "Normal");
});
afterAll(() => {
  stopAriKernel();
  clearSessionProfile(SESSION);
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  sent = [];
  getApprovalManager().clearSession(SESSION);
});

/** Send to the same person, answering any card with `answer`. */
async function email(subject: string, answer: Answer) {
  const cards: Card[] = [];
  const result = await dispatchOne(
    { id: `send-${++seq}`, name: "email_send", args: { to: "sam@example.com", subject, body: `Message ${seq}` } },
    {
      toolMap: new Map([["email_send", emailSend]]), security, sessionId: SESSION, callContext: "local",
      onEvent: (e) => {
        if (e.type !== "approval_requested") return;
        cards.push(e);
        getApprovalManager().resolveApproval(e.approvalId, answer !== "no", answer === "always");
      },
    },
  );
  return { result, cards };
}

it("a remembered yes runs a later matching call without a card, but a call a gate flags asks again", async () => {
  expect((await email("Hello", "always")).cards).toHaveLength(1);
  expect((await email("Follow-up", "no")).cards).toEqual([]);
  expect(sent).toEqual(["Hello", "Follow-up"]);

  const declined = await email("Repeat one", "no");
  expect(declined.cards).toHaveLength(1);
  expect(declined.cards[0].context).toContain(GATE_REASON);
  expect(declined.result.status).toBe("declined");
  expect(sent).toEqual(["Hello", "Follow-up"]);

  expect((await email("Repeat two", "yes")).cards).toHaveLength(1);
  expect(sent).toEqual(["Hello", "Follow-up", "Repeat two"]);
});

it("\"always\" on a card a gate asked for covers that call only", async () => {
  expect((await email("Repeat three", "always")).cards).toHaveLength(1);
  expect((await email("Repeat four", "no")).cards).toHaveLength(1);
  expect((await email("Plain", "no")).cards).toHaveLength(1);
  expect(sent).toEqual(["Repeat three"]);
});
