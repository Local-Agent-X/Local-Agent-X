// A chat's prompt pins outlive the server. Each holder kept its copy in memory
// only, so a restart rebuilt the head from the current state and the chat's
// next message read the whole prompt again: 283k tokens, two minutes, on a
// local model with a 630k window (2026-12-31).
import { beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../types.js";
import { pinMemoryContext } from "../canonical-loop/chat-runner/local-memory-pin.js";
import { sessionDeferredManifest } from "../tools/deferred-manifest-pin.js";
import {
  _dropSessionPromptPinsFromMemoryForTests as restart, _resetSessionPromptPinsForTests, forgetSessionPromptPins,
  PINS_KEPT_MS, pinForSessionPrompt, sessionPromptPin,
} from "./session-prompt-pins.js";
import { snapshotForSession } from "./session-prompt-snapshot.js";

const tool = (name: string) =>
  ({ name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) }) as unknown as ToolDefinition;

beforeEach(() => _resetSessionPromptPinsForTests());

describe("the store", () => {
  it("gives back after a restart what was pinned before it, each key its own", () => {
    pinForSessionPrompt("chat-1", "a", { text: "one" });
    pinForSessionPrompt("chat-1", "b", ["two"]);
    pinForSessionPrompt("chat-2", "a", "other chat");
    restart();
    expect(sessionPromptPin("chat-1", "a")).toEqual({ text: "one" });
    expect(sessionPromptPin("chat-1", "b")).toEqual(["two"]);
    expect(sessionPromptPin("chat-2", "a")).toBe("other chat");
    expect(sessionPromptPin("chat-3", "a")).toBeUndefined();
  });

  it("does not read back pins older than it keeps them, and holds them while the server stays up", () => {
    pinForSessionPrompt("chat-1", "a", "old", 1_000);
    expect(sessionPromptPin("chat-1", "a", 1_000 + PINS_KEPT_MS + 1)).toBe("old");
    restart();
    expect(sessionPromptPin("chat-1", "a", 1_000 + PINS_KEPT_MS)).toBe("old");
    restart();
    expect(sessionPromptPin("chat-1", "a", 1_000 + PINS_KEPT_MS + 1)).toBeUndefined();
  });

  it("forgets an erased chat, saved copy included", () => {
    pinForSessionPrompt("chat-1", "a", "gone");
    forgetSessionPromptPins("chat-1");
    expect(sessionPromptPin("chat-1", "a")).toBeUndefined();
    restart();
    expect(sessionPromptPin("chat-1", "a")).toBeUndefined();
  });

  it("holds a chat whose id is no file name in memory only", () => {
    pinForSessionPrompt("../outside", "a", "kept");
    expect(sessionPromptPin("../outside", "a")).toBe("kept");
    restart();
    expect(sessionPromptPin("../outside", "a")).toBeUndefined();
  });
});

describe("every part of the head a chat holds is the same after a restart", () => {
  it("a frozen section keeps the text the chat began with", async () => {
    expect(await snapshotForSession("chat-1", "app-manifest", async () => "214 routes")).toBe("214 routes");
    restart();
    expect(await snapshotForSession("chat-1", "app-manifest", async () => "215 routes")).toBe("214 routes");
    expect(await snapshotForSession("chat-new", "app-manifest", async () => "215 routes")).toBe("215 routes");
  });

  it("a section frozen empty stays empty", async () => {
    await snapshotForSession("chat-1", "integrations", async () => "");
    restart();
    expect(await snapshotForSession("chat-1", "integrations", async () => "an API")).toBe("");
  });

  it("the deferred-tool manifest keeps its bytes when a listed tool was loaded meanwhile", () => {
    const catalog = ["read", "write", "browser", "calendar_add"].map(tool);
    const first = sessionDeferredManifest("chat-1", catalog, catalog.slice(0, 1));
    restart();
    expect(sessionDeferredManifest("chat-1", catalog, catalog.slice(0, 2))).toBe(first);
  });

  it("the memory context keeps the head it was built with, and tells each new line once", () => {
    expect(pinMemoryContext("chat-1", "- likes tea").head).toBe("- likes tea");
    restart();
    const next = pinMemoryContext("chat-1", "- likes tea\n- has a dog");
    expect(next.head).toBe("- likes tea");
    expect(next.changes).toContain("- has a dog");
    restart();
    expect(pinMemoryContext("chat-1", "- likes tea\n- has a dog")).toEqual({ head: "- likes tea", changes: "" });
  });
});
