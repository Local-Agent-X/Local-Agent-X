// A display copy is never an input: what a client was shown may be masked, so
// an action on an offer reads the offer from the stored chat.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { describe, expect, it, vi } from "vitest";
import { displayCopy } from "./display-copy.js";
import { messageText, storedHandoff, storedSessionOffer } from "./stored-offer.js";
import { scrubMetadata } from "../tool-execution/tool-message-carry.js";

const call = (id: string, name: string, args: unknown): ChatCompletionMessageParam =>
  ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

const OFFER = { title: "Fix github_pat_dashboard_settings_page", brief: "Dev database: postgres://localhost:5432/shop_dev. Rename github_pat_dashboard_settings_page.tsx" };
/** An offer as a reloaded chat shows it: masked when saved, and again when read. */
const shown = <T>(offer: T): T => (displayCopy({ role: "assistant", metadata: scrubMetadata(offer) }) as { metadata: T }).metadata;

describe("a session_start offer", () => {
  const messages = [call("c1", "session_start", { title: "Other", brief: "Other work" }), call("c2", "session_start", OFFER)];

  it("is the stored one, byte for byte, when the client names its call", () => {
    expect(shown(OFFER)).not.toEqual(OFFER);
    expect(storedSessionOffer(messages, { callId: "c2" }, shown(OFFER))).toEqual(OFFER);
    expect(storedSessionOffer(messages, { callId: "c2" }, null)).toEqual(OFFER);
  });

  it("is found by its masked text for a client that sends no id, as the phone does", () => {
    expect(storedSessionOffer(messages, {}, shown(OFFER))).toEqual(OFFER);
    expect(storedSessionOffer(messages, {}, { title: "Made up [REDACTED]", brief: "x" })).toBeNull();
  });

  it("is not looked for when a client with no id sends unmasked text: that is used as before", () => {
    expect(storedSessionOffer(messages, {}, OFFER)).toBeNull();
  });
});

describe("a Code mode handoff", () => {
  it("is the stored folder and brief, whatever the client was shown", () => {
    const root = mkdtempSync(join(tmpdir(), "stored-offer-"));
    try {
      const folder = join(root, "vercel_dashboard_redesign_2026");
      mkdirSync(folder);
      writeFileSync(join(folder, "github_pat_rotation_and_cleanup_plan.md"), "# Goal\n");
      const messages = [call("h1", "code_handoff", { folder, brief: join(folder, "github_pat_rotation_and_cleanup_plan.md") })];
      const real = { folder, brief: "github_pat_rotation_and_cleanup_plan.md" };
      expect(storedHandoff(messages, "chat-x", { callId: "h1" }, { folder: "masked", brief: "masked" })).toEqual(real);
      expect(storedHandoff(messages, "chat-x", {}, { folder, brief: displayCopy(real.brief) })).toEqual(real);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a tap on a recap's answer", () => {
  const label = "sk-fadingCircleAnimation";
  const messages = [call("w1", "wrap_up", { recap: "Done.", ask: "Which?", actions: [label, "Not now"] })];
  const read = () => messages;

  it("says the agent's own words, by the call and the option, or by the masked label", () => {
    expect(displayCopy(label)).not.toBe(label);
    expect(messageText(read, { callId: "w1", option: 0 }, displayCopy(label))).toBe(label);
    expect(messageText(read, { callId: "w1", option: 1 }, "Not now")).toBe("Not now");
    expect(messageText(read, undefined, displayCopy(label))).toBe(label);
  });

  it("leaves every other message as it was sent, without reading the chat", () => {
    const never = vi.fn(read);
    expect(messageText(never, undefined, "hello")).toBe("hello");
    expect(messageText(never, { callId: 5, option: "x" }, "hello")).toBe("hello");
    expect(never).not.toHaveBeenCalled();
    expect(messageText(read, { callId: "gone", option: 0 }, "Yes")).toBe("Yes");
  });
});
