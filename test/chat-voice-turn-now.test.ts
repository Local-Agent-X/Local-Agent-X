// @vitest-environment happy-dom
//
// A spoken turn that works after its first words must not look finished
// (chat-voice-turn-now.js). On 2026-12-25 "On it. I'm looking at how the
// website's pages are set up" stayed on screen for two minutes of tool calls
// with nothing under it, and the side panel said "Nothing running". Drives the
// real voice handler with the real scripts, loaded as app.html loads them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const js = (file: string) => readFileSync(join(here, "../public/js/" + file), "utf8");
const g = globalThis as unknown as Record<string, any>;

type Work = { now: { title: string; on: string } | null };
let voiceTurnOf: (chatId: string) => object | null;
let nowOf: (chatId: string) => Work["now"];

const fire = (msg: Record<string, unknown>) => g.handleVoiceWsMessage({ data: JSON.stringify(msg) });
const line = () => document.querySelector(".msg.assistant .turn-now-what")?.textContent ?? null;
const reply = () => document.querySelector(".msg.assistant .voice-reply-text")?.textContent ?? null;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="messages"></div>';
  Object.assign(g, {
    dictateMode: false, voicePartialEl: null, voiceLastUserEl: null, voiceCutReplyEl: null, voiceContinuing: null,
    voiceCurrentMsgEl: null, voiceCurrentMsgBody: null, voiceCurrentMsgText: "", voicePlaybackNode: null,
    voiceBrowserTtsActive: false, _voiceBrowserTtsBuf: "", activeChat: { id: "chat-1", messages: [] },
    updateVoiceUI: () => {}, thinkingPhrase: () => "Working the angles", ChatStreamStore: undefined,
    addMessageEl: (role: string, text: string) => {
      const div = document.createElement("div");
      div.className = "msg " + role;
      div.innerHTML = '<div class="msg-body"></div>';
      div.querySelector(".msg-body")!.textContent = text;
      document.getElementById("messages")!.appendChild(div);
      return div;
    },
  });
  const src = [
    "shared-escape.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-tool-cards.js", "chat-progress.js",
    "chat-turn-flow.js", "chat-render-artifacts.js", "chat-voice-turn-now.js", "chat-voice-ws-handler.js",
    "chat-agent-feeds-render.js", "chat-agent-feeds-ambient.js", "chat-agent-feeds-jobs.js", "side-overview.js",
  ].map(js).join("\n");
  // eslint-disable-next-line no-new-func
  const page = new Function(src + "\nreturn { handleVoiceWsMessage, voiceTurnOf, nowOf: (id) => overviewWork({}, Date.now(), overviewTurn(id)).now };")();
  g.handleVoiceWsMessage = page.handleVoiceWsMessage;
  voiceTurnOf = page.voiceTurnOf;
  nowOf = page.nowOf;
  fire({ type: "ready", sessionId: "chat-1" });
});

afterEach(() => { fire({ type: "assistant_done", text: "" }); vi.useRealTimers(); });

describe("a spoken turn that works after its first words", () => {
  it("names the step under the words, in the reply and in the side panel, until it ends", () => {
    fire({ type: "agent_start" });
    expect(line()).toBe("Working the angles");
    fire({ type: "assistant_delta", text: "On it." });
    expect(reply()).toBe("On it.");
    expect(line()).toBe("Writing");

    fire({ type: "tool_start", toolName: "read", toolCallId: "c1", args: { path: "site/delete-account.html" } });
    expect(reply()).toBe("On it.");
    expect(line()).toBe("Reading delete-account.html");
    expect(nowOf("chat-1")).toMatchObject({ title: "Working on your message", on: "Reading delete-account.html" });
    vi.advanceTimersByTime(65_000);
    expect(document.querySelector(".turn-now-elapsed")!.textContent).toBe("1m 5s");

    fire({ type: "tool_end", toolName: "read", toolCallId: "c1" });
    expect(line()).toBe("Working the angles");
    fire({ type: "assistant_delta", text: "It's written." });
    expect(reply()).toBe("On it.\n\nIt's written.");

    fire({ type: "assistant_done", text: "" });
    expect(document.querySelector(".turn-now")).toBeNull();
    expect(reply()).toBe("On it.\n\nIt's written.");
    expect(nowOf("chat-1")).toBeNull();
  });

  it("stops saying Writing once the words stop and nothing else has come", () => {
    fire({ type: "agent_start" });
    fire({ type: "assistant_delta", text: "Let me look." });
    vi.advanceTimersByTime(8_000);
    expect(line()).toBe("Working the angles");
  });

  it("belongs to the chat the call was opened in, not the one on screen", () => {
    fire({ type: "agent_start" });
    expect(voiceTurnOf("chat-1")).not.toBeNull();
    expect(voiceTurnOf("chat-2")).toBeNull();
    expect(nowOf("chat-2")).toBeNull();
  });

  it("leaves no empty, still-thinking bubble when it is cut off or fails before a word", () => {
    fire({ type: "agent_start" });
    fire({ type: "assistant_interrupted" });
    expect(document.querySelector(".msg.assistant")).toBeNull();
    fire({ type: "agent_start" });
    fire({ type: "agent_error", message: "no key" });
    expect(document.querySelector(".msg.assistant")).toBeNull();
    expect(nowOf("chat-1")).toBeNull();
  });
});

describe("the side panel during a typed reply", () => {
  it("shows the reply in progress, which used to read as nothing running", () => {
    const entry = { status: "streaming", turnStartedMs: Date.now() - 5000, lastContentMs: Date.now(), blocks: [], toolEvents: [{ type: "start", name: "bash", toolCallId: "b1", args: { command: "npm test" } }] };
    (window as any).ChatStreamStore = g.ChatStreamStore = { isStreaming: (id: string) => id === "chat-9", get: () => entry };
    expect(nowOf("chat-9")).toMatchObject({ on: "Running: npm test", elapsed: "5s" });
    expect(nowOf("chat-8")).toBeNull();
  });
});
