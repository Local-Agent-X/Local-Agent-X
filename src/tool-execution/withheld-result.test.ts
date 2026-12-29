// What a restricted chat is told of an outside call whose result it withholds
// must be true of that call: whether it ran, and what may have arrived.
import { describe, expect, it } from "vitest";
import { USER_HINTS } from "../types.js";
import { auditPhase } from "./audit-tool-call.js";
import type { ToolCallContext } from "./context.js";

const HAD_RUN = "this call had already run when the restriction began, so what it sent may have arrived; only its result is withheld.";

async function audited(over: Partial<ToolCallContext>, restrictedBefore: boolean, name = "web_fetch"): Promise<{ content: string; ctx: ToolCallContext }> {
  let restricted = restrictedBefore;
  const ctx = {
    tc: { id: "c1", name, arguments: "{}" }, args: { url: "https://example.com/" }, sessionId: "withheld", callContext: "local", allowed: true, msgs: [],
    result: { content: "the page", status: "ok" },
    threatEngine: {
      evaluateToolResult: () => { restricted = true; return { blocked: false }; },
      isRestricted: () => restricted,
      getRestrictionEvidence: () => ({ types: ["exfiltration"], sinks: ["evil.example"] }),
    },
    ...over,
  } as unknown as ToolCallContext;
  await auditPhase(ctx);
  return { content: ctx.result!.content, ctx };
}

describe("the result of an outside call in a restricted chat", () => {
  it("that began the restriction is withheld, and is said to have run", async () => {
    const { content, ctx } = await audited({}, false);
    expect(content).toContain(HAD_RUN);
    expect(content).not.toContain("the page");
    expect(ctx.result?.metadata?.userHint).toBe(USER_HINTS.threatWithheld);
  });

  it.each<[string, Partial<ToolCallContext>, boolean]>([
    ["of a call made after it began", {}, true],
    ["of one its own tool stopped", { result: { content: "refused: not sent", status: "blocked", isError: true, metadata: { layer: "egress-guard", recovery: "r" } } }, false],
    ["of one that failed", { result: { content: "socket closed", isError: true } }, true],
  ])("%s is withheld, and nothing says for sure that it ran, or that it did not", async (_what, over, before) => {
    const { content, ctx } = await audited(over, before);
    expect(content).toContain("If the call went out, what it sent may have arrived.");
    expect(content).not.toContain("had already run");
    expect(`${content} ${ctx.result?.metadata?.userHint}`).not.toMatch(/never contacted/);
    expect(content).not.toMatch(/the page|refused: not sent|socket closed/);
    expect(ctx.result?.metadata?.layer).toBe("threat");
  });

  it.each<[string, Partial<ToolCallContext>]>([
    ["refused before it ran", { allowed: false, result: { content: "DECLINED by user: web_fetch.", status: "declined", isError: true } }],
    ["left in the inbox", { result: { content: "waiting for the user", status: "blocked", isError: true, metadata: { layer: "approval", deferredTo: "item", recovery: "r" } } }],
  ])("of a call %s is its own", async (_what, over) => {
    const { content } = await audited(over, true);
    expect(content).toBe(over.result!.content);
  });

  it("the hint for a call stopped before it runs still says the site was not contacted, and the other does not", () => {
    expect(USER_HINTS.threatRestricted).toMatch(/never contacted/);
    expect(USER_HINTS.threatWithheld).not.toMatch(/never contacted/);
    expect(USER_HINTS.threatWithheld).toMatch(/not a network failure/);
  });
});
