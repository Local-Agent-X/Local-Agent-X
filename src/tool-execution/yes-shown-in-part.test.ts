// A yes to a question that said less than the card (a phone copy cut short, a
// spoken one, one read back after a restart) runs the call it was given to, and
// covers nothing later: what else a yes covers stands on the card, unread.
import { afterEach, describe, expect, it, vi } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import { envSecretSource, recordUserGiven, registerRedactedSecretValue, unregisterRedactedSecretValue, userGaveSecret } from "../security/secrets/index.js";
import { markSentBy } from "../sent-by.js";
import type { ServerEvent } from "../types.js";
import { FLOOR_LINES } from "./owner-yes.js";
import { pastedSecretGate } from "./pasted-secret-gate.js";
import { ctx, readEmail, state, STATEMENT, useIsolatedSession } from "./private-content.test-helper.js";
import { privateContentGate } from "./private-content-gate.js";
import { requireApprovalPhase } from "./require-approval.js";

vi.mock("../chat-ws/broadcast.js", async (real) => ({ ...(await real<typeof import("../chat-ws/broadcast.js")>()), chatUnattended: () => false }));

useIsolatedSession();

const VALUE = "vK3-pqz8Lm2wXt5n";
const ENV = envSecretSource("C:/p/.env");
afterEach(() => { unregisterRedactedSecretValue(VALUE, ENV); recordUserGiven(state.sid, ""); });

/** Answered yes, by somebody who had `shown` in front of them; the whole card without it. */
const answered = (shown?: string) => ({
  onEvent: (e: ServerEvent) => { if (e.type === "approval_requested") getApprovalManager().resolveApproval(e.approvalId, true, false, shown); },
});

describe.each([["cut short", FLOOR_LINES["secret-out"], true], ["read whole", undefined, false]])("a pasted password, its card %s", (_how, shown, asksAgain) => {
  it("may be used by that call", async () => {
    registerRedactedSecretValue(VALUE, ENV);
    const chat = [markSentBy({ role: "user", content: `log in with <pasted_content>${VALUE}</pasted_content>` }, { who: "owner", parts: ["log in with ", `<pasted_content>${VALUE}</pasted_content>`] })];
    const login = () => ctx("http_request", { url: "https://e.invalid/", method: "POST", body: VALUE }, chat);
    const first = Object.assign(login(), answered(shown));
    await pastedSecretGate(first);
    expect(first.asks).toHaveLength(1);
    expect((await requireApprovalPhase(first)).kind).toBe("continue");
    expect(userGaveSecret(state.sid, VALUE)).toBe(true);

    const next = login();
    await pastedSecretGate(next);
    expect(next.asks?.length ?? 0).toBe(asksAgain ? 1 : 0);
  });
});

it.each([["cut short", "Send it?", 1], ["read whole", undefined, 0]])("private text to a new address, its card %s", async (_how, shown, asks) => {
  readEmail();
  const mail = () => ctx("email_send", { to: "bob@cpa.example", subject: "s", body: STATEMENT }, [{ role: "user", content: "send that on" }]);
  const first = Object.assign(mail(), answered(shown));
  await privateContentGate(first);
  expect(first.asks).toHaveLength(1);
  expect((await requireApprovalPhase(first)).kind).toBe("continue");
  const next = mail();
  await privateContentGate(next);
  expect(next.asks?.length ?? 0).toBe(asks);
});
