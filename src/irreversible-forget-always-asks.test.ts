// A confirmed memory_forget deletes for good, so it always shows the card,
// whatever the user's latest message says (owner, 2026-12-26). "Delete the temp
// file" used to let the agent hard-delete facts the user told it, unasked.
import { describe, expect, it } from "vitest";
import { applyIrreversibleFloor } from "./approval-decision.js";

const SAID = ["Delete the temp file", "scrap that plan", "don't forget to call Sam", "Forget everything about Acme."];

describe("a confirmed hard forget asks whatever the latest message says", () => {
  it.each(SAID)("%s", (user) => {
    expect(applyIrreversibleFloor("allow", "memory_forget", { query: "acme", confirm: true }, { user })).toBe("ask");
    expect(applyIrreversibleFloor("allow-with-rollback", "memory_forget", { query: "acme", confirm: true }, { user })).toBe("ask");
    expect(applyIrreversibleFloor("allow", "memory_forget_imports", { source: "x", confirm: true }, { user })).toBe("ask");
  });
});

describe("the rest of the floor is as it was", () => {
  it.each(SAID)("the preview asks nothing: %s", (user) => {
    expect(applyIrreversibleFloor("allow", "memory_forget", { query: "acme" }, { user })).toBe("allow");
    expect(applyIrreversibleFloor("allow", "memory_forget", { query: "acme", confirm: false }, { user })).toBe("allow");
  });

  it.each(SAID)("a deny stays a deny and an ask stays an ask: %s", (user) => {
    expect(applyIrreversibleFloor("deny", "memory_forget", { query: "acme", confirm: true }, { user })).toBe("deny");
    expect(applyIrreversibleFloor("ask", "memory_forget", { query: "acme", confirm: true }, { user })).toBe("ask");
  });

  it("a confirmed memory_forget_imports still asks when the message asks for no deletion", () => {
    expect(applyIrreversibleFloor("allow", "memory_forget_imports", { source: "x", confirm: true }, { user: "What do you know about Acme?" })).toBe("ask");
  });
});
