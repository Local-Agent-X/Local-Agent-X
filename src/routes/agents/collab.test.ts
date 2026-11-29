// Who may join a collab, which chats may start one, and what a tab is told
// about one (routes/agents/collab.ts).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collabHostRefusal, collabView, parseMembers } from "./collab.js";
import type { Collab } from "../../agency/collab.js";
import { _setAgentBindingsForTest, createAgentBindingStore } from "../../session/agent-binding.js";

const signedIn = () => true;

describe("the members a collab starts with", () => {
  it("takes two to four different models and names each by its model", () => {
    const out = parseMembers([{ provider: "anthropic", model: "opus-x" }, { provider: "xai", model: "grok-x" }], signedIn);
    expect(out).toEqual({ members: [
      { provider: "anthropic", model: "opus-x", label: "opus-x" },
      { provider: "xai", model: "grok-x", label: "grok-x" },
    ] });
  });

  it("refuses one model, five models, and the same model twice", () => {
    const m = (provider: string, model: string) => ({ provider, model });
    expect(parseMembers([m("xai", "g")], signedIn)).toEqual({ error: "A collab has 2 to 4 models." });
    expect(parseMembers([m("xai", "a"), m("xai", "b"), m("xai", "c"), m("xai", "d"), m("xai", "e")], signedIn)).toEqual({ error: "A collab has 2 to 4 models." });
    expect(parseMembers([m("xai", "g"), m("xai", "g")], signedIn)).toEqual({ error: "Each member must be a different model." });
    expect(parseMembers("nope", signedIn)).toEqual({ error: "A collab has 2 to 4 models." });
  });

  it("refuses a provider that is not a provider, and one that is not signed in", () => {
    expect(parseMembers([{ provider: "nope", model: "x" }, { provider: "xai", model: "g" }], signedIn)).toHaveProperty("error");
    const out = parseMembers([{ provider: "anthropic", model: "o" }, { provider: "xai", model: "g" }], (p) => p !== "xai");
    expect("error" in out && out.error).toContain("is not signed in");
  });

  it("says which provider when two serve a model of the same name", () => {
    const out = parseMembers([{ provider: "openai", model: "same" }, { provider: "codex", model: "same" }], signedIn);
    expect("members" in out && out.members.map((x) => x.label)).toEqual(["same (openai)", "same (codex)"]);
  });
});

describe("the chats a collab may start from", () => {
  afterEach(() => _setAgentBindingsForTest(null));

  it("an ordinary chat, never a code session or a personal agent's own chat", () => {
    const bindings = createAgentBindingStore(join(mkdtempSync(join(tmpdir(), "lax-collab-host-")), "bindings.json"));
    _setAgentBindingsForTest(bindings);
    bindings.set("chat-bob", "tpl-bob");
    expect(collabHostRefusal({ id: "chat-plain" })).toBeUndefined();
    expect(collabHostRefusal({ id: "chat-repo", mode: "code" })).toBe("Start a research collab from a chat, not a code session.");
    expect(collabHostRefusal({ id: "chat-bob" })).toBe("Start a research collab from an ordinary chat, not a personal agent's.");
  });
});

describe("what a tab is told about a collab", () => {
  it("lists the host's chat then each member's, where it is, and how many claims are still disputed", () => {
    const c: Collab = {
      id: "collab-1", hostId: "host", hostTitle: "Host", question: "Q?", steps: 3, depth: "deep", phase: "answer", disputeRound: 0,
      state: "running", startedAt: "2026-11-11T00:00:00.000Z",
      members: [
        { sessionId: "m1", provider: "anthropic", model: "o", label: "o", letter: "A", report: "THE REPORT TEXT" },
        { sessionId: "m2", provider: "xai", model: "g", label: "g", letter: "B", report: "", dropped: "it gave no answer" },
      ],
      claims: [
        { id: "A1", owner: "A", text: "x", source: "", verdicts: [{ by: "B", verdict: "challenged", why: "no", source: "" }] },
        { id: "A2", owner: "A", text: "y", source: "", verdicts: [{ by: "B", verdict: "confirmed", why: "", source: "" }] },
      ],
    };
    const view = collabView(c);
    expect(view.chatIds).toEqual(["host", "m1", "m2"]);
    expect(view).toMatchObject({ steps: 3, depth: "deep", phase: "answer", claims: 2, disputed: 1, note: "" });
    expect(view.members).toEqual([
      { sessionId: "m1", label: "o", provider: "anthropic", model: "o", reported: true, dropped: "" },
      { sessionId: "m2", label: "g", provider: "xai", model: "g", reported: false, dropped: "it gave no answer" },
    ]);
    // The reports themselves stay on the server: each is in its member's chat.
    expect(JSON.stringify(view)).not.toContain("THE REPORT TEXT");
  });
});
