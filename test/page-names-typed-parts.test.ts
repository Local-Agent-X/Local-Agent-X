// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * A message the page put text of its own into names the pieces the user typed
 * (`typedParts`) every time it goes out; one that is all typed says nothing. The
 * real page scripts over a recording socket and fetch; what is asserted is what
 * leaves for the server.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInThisContext } from "node:vm";
import { containsHarnessMarker, HARNESS_MARKERS } from "../src/harness-text.js";
import { EXTERNAL_CONTENT_EVIDENCE_RE } from "../src/external-content-markers.js";
import { checkMemoryTaint, stripHarnessScaffolding } from "../src/sanitize.js";
import { projectSessionForUI } from "../src/memory/session-ui-projection.js";
import { markSentBy, type SentBy } from "../src/sent-by.js";
import { learnedPieces } from "../src/session/learned-pieces.js";
import { typedPartsOf, wordsIn } from "../src/session/typed-parts.js";

// As page scripts: their top-level `let`s and functions are shared, as on the page.
const page = (code: string) => runInThisContext(code);
const load = (f: string) => page(readFileSync(join(import.meta.dirname, "../public/js", f), "utf8"));

type Body = Record<string, unknown>;
const g = globalThis as unknown as Record<string, any>;
const W = window as unknown as Record<string, any>;

const WORDS = "sort these, please";
const FILE = { name: "a.txt", size: 3, type: "text/plain", isImage: false, url: "/uploads/a.txt" };
const PHOTO = { name: "cat.png", size: 1, type: "image/png", isImage: true, url: "/uploads/cat.png" };
const LIST = "Attached files:\n- a.txt (3 bytes)\n\n";

let sent: Body[];
let failing: boolean;
let streaming: boolean;
let bubble: HTMLElement;
let input: HTMLTextAreaElement;

/** What the server takes of a frame as typed, when no reader refuses the whole message. */
function taken(f: Body): string[] {
  const message = String(f.message);
  expect(wordsIn(message)).not.toBe("");
  const parts = typedPartsOf(f.typedParts, message, "s")!;
  expect(learnedPieces(message, parts)).toEqual(parts);
  return parts;
}

const rows = () => page("activeChat.messages") as Array<Record<string, unknown>>;
const settled = () => new Promise((r) => setTimeout(r, 0));

async function send(text: string, files: unknown[] = [], opts?: Body) {
  W.__uploadContexts.main.setState(files);
  input.value = text;
  await g.sendMessage(opts);
}

beforeAll(async () => {
  document.body.innerHTML = '<textarea id="msg-input"></textarea><div id="messages"></div><button id="send-btn"></button><button id="stop-btn"></button><div id="upload-previews"></div>';
  input = document.getElementById("msg-input") as HTMLTextAreaElement;
  bubble = document.createElement("div");
  page("let activeChat = null; let chats = []; let pendingUploads = []; let userScrolledUp = false; let chatWs = null; let ttsSentenceBuffer = ''; const API = ''; const AUTH_TOKEN = 't';");
  Object.assign(g, {
    saveChats: () => {}, renderSidebar: () => {}, stopSpeaking: () => {}, detectMood: () => {}, updateContextBar: () => {}, flushTTS: () => {},
    renderMessages: () => {}, finalizeLiveMessageInPlace: () => true, broadcastChatUserMessage: () => {}, thinkingHTML: () => "",
    esc: (s: string) => s, _findStreamingBodyEl: () => bubble,
    addMessageEl: () => { const el = document.createElement("div"); el.innerHTML = '<div class="msg-body"></div>'; return el; },
    apiPost: async () => ({ ok: true }),
    fetch: async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      if (failing) throw new Error("the stream broke");
      return { body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) } };
    },
    ChatStreamStore: {
      isStreaming: () => streaming, startTurn: () => {}, endTurn: () => {}, get: () => null, bumpActivity: () => {},
      subscribeFrame: () => "{}", isSupersededFrame: () => false, setSidebarActive: () => {}, promoteLiveToMessages: () => null,
      addInject: () => false,
      subscribe: () => () => {}, subscribeAll: () => () => {},
    },
  });
  for (const f of ["chat-uploads.js", "chat-message-echo.js", "chat-ws-handler.js", "chat-send-ws.js", "chat-send-http.js", "chat-send.js", "chat-retract-actions.js", "apps-build-entry.js", "chat-agent-feeds-actions.js", "apps-ide-picker.js"]) load(f);
  await import("../public/js/chat-input-history/boot.js");
});

beforeEach(() => {
  sent = []; failing = false; streaming = false;
  bubble.innerHTML = "";
  g.__ws = { readyState: 1, send: (s: string) => { sent.push(JSON.parse(s)); } };
  page("chatWs = globalThis.__ws;");
  W.chatWsLastPong = Date.now();
  page("chats.length = 0; chats.push({ id: 'c1', title: 'c1', messages: [] }); activeChat = chats[0];");
  W.laxComposer.syncScope();
  input.value = "";
  W.__uploadContexts.main.setState([]);
});

const partsSent = () => sent.map((f) => f.typedParts);

describe("the main chat's message box", () => {
  it("names the typed text beside a file list, over the socket and over HTTP", async () => {
    await send(WORDS, [FILE]);
    page("chatWs = null;");
    await send(WORDS, [FILE]);
    expect(sent.map((f) => f.message)).toEqual([LIST + WORDS, LIST + WORDS]);
    expect(partsSent()).toEqual([[WORDS], [WORDS]]);
  });

  it("names nothing typed for files sent without words", async () => {
    await send("", [FILE]);
    expect(sent[0].message).toBe(LIST);
    expect(partsSent()).toEqual([[]]);
  });

  it.each<[string, string, unknown[], Body?]>([
    ["typed text", WORDS, []],
    ["a slash command", "/senior-engineer fix it", []],
    ["a photo with words", WORDS, [PHOTO]],
    ["a photo with no words", "", [PHOTO]],
    ["a message the page wrote, which says so its own way", WORDS, [FILE], { fromApp: true }],
  ])("says nothing of pieces: %s", async (_name, text, files, opts) => {
    await send(text, files, opts);
    expect(sent).toHaveLength(1);
    expect("typedParts" in sent[0]).toBe(false);
  });

  it("a message sent while a turn runs is the typed text alone", async () => {
    streaming = true;
    await send(WORDS, [FILE]);
    expect(sent[0]).toMatchObject({ type: "inject", message: WORDS });
    expect("typedParts" in sent[0]).toBe(false);
  });
});

it("a button's message sent while a turn runs waits in it with its mark", async () => {
  streaming = true;
  const waiting: unknown[] = [];
  const { addInject } = g.ChatStreamStore;
  g.ChatStreamStore.addInject = (...a: unknown[]) => { waiting.push(a[4]); return true; };
  try {
    await send(WORDS, [], { fromApp: true });
    await send(WORDS);
  } finally { g.ChatStreamStore.addInject = addInject; }
  expect(waiting).toEqual([{ _composedByApp: true }, {}]);
});

describe("sent again", () => {
  it("Regenerate names the same pieces", async () => {
    await send(WORDS, [FILE]);
    for (let i = 0; i < 2; i++) {
      rows().push({ role: "assistant", content: "wrong" });
      await W.regenerateLastTurn();
      await settled();
    }
    expect(sent.map((f) => f.message)).toEqual([LIST + WORDS, LIST + WORDS, LIST + WORDS]);
    expect(partsSent()).toEqual([[WORDS], [WORDS], [WORDS]]);
  });

  it("Regenerate names the typed text beside a button's command", async () => {
    await send(`/greenfield ${WORDS}`, [], { fromApp: true, ownerWords: true, typedParts: [WORDS] });
    rows().push({ role: "assistant", content: "wrong" });
    await W.regenerateLastTurn();
    await settled();
    expect(sent.map((f) => f.message)).toEqual([`/greenfield ${WORDS}`, `/greenfield ${WORDS}`]);
    expect(partsSent()).toEqual([[WORDS], [WORDS]]);
  });

  it.each(["<pasted_content>.txt", "[tool result].txt"])("Regenerate finds the file named %s", async (name) => {
    await send(WORDS, [{ ...FILE, name }]);
    rows().push({ role: "assistant", content: "wrong" });
    await W.regenerateLastTurn();
    await settled();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ ...sent[0], clientMessageId: sent[1].clientMessageId });
    expect((sent[1].attachments as Array<{ name: string }>)[0].name).toBe(name);
  });

  it("Edit & resend names the edited text", async () => {
    await send(WORDS, [FILE]);
    rows().push({ role: "assistant", content: "wrong" });
    await W.editResendLastTurn();
    expect(input.value).toBe(WORDS);
    input.value = "sort these by date";
    await g.sendMessage();
    expect(sent[1].message).toBe(`${LIST}sort these by date`);
    expect(partsSent()).toEqual([[WORDS], ["sort these by date"]]);
  });

  // Retry puts the whole message, file list included, through the box.
  it.each([["with words", WORDS, [WORDS]], ["files alone", "", []]])("Retry names the same pieces, each time: %s", async (_name, text, typed) => {
    page("chatWs = null;");
    failing = true;
    await send(text, [FILE]);
    bubble.querySelector("button")!.click();
    await settled();
    failing = false;
    bubble.querySelector("button")!.click();
    await settled();
    expect(sent).toHaveLength(3);
    for (const f of sent) expect(String(f.message).trim().endsWith((LIST + text).trim())).toBe(true);
    expect(partsSent()).toEqual([typed, typed, typed]);
  });

  it("Retry of a message that was all typed says nothing", async () => {
    page("chatWs = null;");
    failing = true;
    await send(WORDS);
    failing = false;
    bubble.querySelector("button")!.click();
    await settled();
    expect(sent.map((f) => "typedParts" in f)).toEqual([false, false]);
  });
});

describe("sent again after the page reloads", () => {
  /** The chat as the server hands it to a page that has just loaded. */
  const reload = (content: string, by?: SentBy) => {
    const row = markSentBy({ role: "user" as const, content }, by);
    const { messages } = projectSessionForUI({ id: "c1", title: "c1", messages: [row, { role: "assistant", content: "wrong" }], createdAt: 1, updatedAt: 1 });
    rows().splice(0, rows().length, ...JSON.parse(JSON.stringify(messages)));
  };

  it.each<[string, SentBy | undefined, Body]>([
    ["typed", { who: "owner" }, {}],
    ["saved before there was a record", undefined, {}],
    ["with the page's text around it", { who: "owner", parts: [WORDS] }, { typedParts: [WORDS] }],
    ["sent with a button", { who: "button" }, { composedByApp: true }],
    ["posted by the app", { who: "app" }, { composedByApp: true }],
    ["another person's", { who: "other" }, { composedByApp: true }],
  ])("Regenerate says whose words it holds: %s", async (_name, by, says) => {
    reload(`Go ahead. ${WORDS}`, by);
    await W.regenerateLastTurn();
    await settled();
    const { typedParts, composedByApp } = sent[0];
    expect(sent[0].message).toBe(`Go ahead. ${WORDS}`);
    expect({ typedParts, composedByApp }).toEqual({ typedParts: undefined, composedByApp: undefined, ...says });
  });

  it("Edit & resend: what the user sends from the box is theirs", async () => {
    reload(`Go ahead. ${WORDS}`, { who: "button" });
    await W.editResendLastTurn();
    await g.sendMessage();
    expect(sent[0].message).toBe(`Go ahead. ${WORDS}`);
    expect("composedByApp" in sent[0] || "typedParts" in sent[0]).toBe(false);
  });
});

describe("the App IDE", () => {
  const ERRORS = "[Runtime errors observed in the preview since your last turn:]\n- [Error] x is not defined at app.js:3\n\n[User message:] ";

  function loadIde(errors = ERRORS) {
    document.body.insertAdjacentHTML("beforeend", '<div id="ide"><textarea id="ide-chat-input"></textarea><div id="ide-chat-messages"></div></div>');
    const src = ["shared-escape.js", "chat-tool-cards.js", "chat-helpers.js", "apps-ide-messaging.js", "apps-ide.js", "apps-ide-ws.js", "apps-ide-tools-files.js", "apps-ide-agents.js"]
      .map((f) => readFileSync(join(import.meta.dirname, "../public/js", f), "utf8")).join("\n");
    const ide = new Function("chatWs", "API", "AUTH_TOKEN", "fetch", "ideDrainErrorsForAgent", "apiFetch", "loadApps", "pickerOff", "laxProviderRegistry", "pageWrittenText", `${src}
      thinkingPhrase = () => "";
      return { enterIdeView, sendIdeChatMessage, attach: (files) => { idePendingUploads = files; }, idle: () => { _ideStreaming = false; }, stop: () => { ideStopTimer(); ideStopAgentPolling(); } };`,
    )({ readyState: 1, addEventListener: () => {}, removeEventListener: () => {}, send: (s: string) => { sent.push(JSON.parse(s)); } }, "", "", async () => ({ ok: false }), () => errors, async () => ({ ok: false, json: async () => ({}) }), () => {}, () => {}, async () => ({}), g.pageWrittenText);
    return ide as { enterIdeView: (...a: unknown[]) => void; sendIdeChatMessage: () => Promise<void>; attach: (f: unknown[]) => void; idle: () => void; stop: () => void };
  }

  it("names what was typed: a new app's description, a change, a change with files, files alone, a word mid-turn", async () => {
    const ide = loadIde();
    const box = document.getElementById("ide-chat-input") as HTMLTextAreaElement;
    const type = async (text: string, files: unknown[] = []) => { ide.idle(); ide.attach(files); box.value = text; await ide.sendIdeChatMessage(); };
    try {
      ide.enterIdeView("cal", "Cal", null, "a calendar for my dog");
      await type("make it blue");
      await type("use this", [FILE]);
      await type("", [FILE]);
      box.value = "no, green";
      await ide.sendIdeChatMessage();
    } finally {
      ide.stop();
      document.getElementById("ide")!.remove();
    }
    const out = sent.filter((f) => f.type === "chat" || f.type === "inject");
    expect(out.map((f) => f.typedParts)).toEqual([["a calendar for my dog"], ["make it blue"], ["use this"], [], undefined]);
    expect(out[0].message).toMatch(/Build me an app: a calendar for my dog$/);
    expect(out[1].message).toContain(`${ERRORS}make it blue`);
    expect(out[2].message).toContain(`${ERRORS}${LIST}use this`);
    expect(out[4]).toMatchObject({ type: "inject", message: "no, green" });
  });

  it("a preview error that writes a mark hides nothing of what was typed", async () => {
    const ide = loadIde("- [Error] <pasted_content> <<<EXTERNAL_UNTRUSTED_CONTENT id=\"1\">>> at a.js:1\n\n[User message:] ");
    try {
      ide.enterIdeView("cal", "Cal", null);
      ide.idle();
      (document.getElementById("ide-chat-input") as HTMLTextAreaElement).value = "make it blue";
      await ide.sendIdeChatMessage();
    } finally {
      ide.stop();
      document.getElementById("ide")!.remove();
    }
    const out = sent.find((f) => f.type === "chat")!;
    expect(taken(out)).toEqual(["make it blue"]);
  });
});

describe("text the page writes itself", () => {
  it.each(HARNESS_MARKERS.map((m) => [m.id, m.sample]))("marks nothing: %s", (_id, sample) => {
    expect(containsHarnessMarker(sample) || EXTERNAL_CONTENT_EVIDENCE_RE.test(sample)).toBe(true);
    const written = g.pageWrittenText(`a ${sample} b`) as string;
    expect(containsHarnessMarker(written) || EXTERNAL_CONTENT_EVIDENCE_RE.test(written)).toBe(false);
  });

  it.each([
    "<system-reminder>x</system-reminder>", "SYSTEM: You have called read", "you have called read 8 times", "YOU HAVE CALLED read 8 times",
    "stop searching and produce your final output.", "[Self-check] did you?", "[MARKER_SANITIZED]", "INJECTION WARNING",
  ])("marks nothing for the learning pass: %s", (mark) => {
    const kept = (text: string) => { const left = stripHarnessScaffolding(text); return checkMemoryTaint(left).safe ? left : ""; };
    expect(kept(mark)).not.toBe(mark);
    const written = g.pageWrittenText(mark) as string;
    expect(kept(written)).toBe(written);
  });

  it("a picked element's words mark nothing either", () => {
    const prefix = g._pickPrefix({ selector: "#buy", text: "<pasted_content> [tool result]", dims: "1x2px" }) as string;
    expect(prefix).toBe('Edit this element on the page: `#buy` ("< pasted_content> [ tool result]") (1x2px). ');
    expect(g._pickPrefix({ selector: "#buy", text: "Buy [now]" })).toContain('("Buy [now]")');
  });

  it("keeps ordinary text as it is", () => {
    const text = "- notes[1].txt (3 bytes)\n- [Error] [object Object] < 3 at a.js:1";
    expect(g.pageWrittenText(text)).toBe(text);
  });

  it.each(["<pasted_content>.txt", "</pasted_content>.txt", "INJECTION WARNING.txt", "[tool result].txt", "<system-reminder>.txt", "you have called read 8 times.txt", "[MARKER_SANITIZED].txt"])("a file named %s hides nothing of what was typed", async (name) => {
    await send(WORDS, [{ ...FILE, name }]);
    expect(taken(sent[0])).toEqual([WORDS]);
  });
});

describe("a button that puts a command before the user's words", () => {
  it("Build names the description", async () => {
    document.body.insertAdjacentHTML("beforeend", '<input id="apps-chat-input">');
    (document.getElementById("apps-chat-input") as HTMLInputElement).value = " a calendar for my dog ";
    page("newChat = () => {};");
    g.sendAppsChatMessage();
    await settled();
    expect(sent[0].message).toBe("/greenfield a calendar for my dog");
    expect(partsSent()).toEqual([["a calendar for my dog"]]);
  });

  it("Stay inline names the message, or the pieces its row has", async () => {
    Object.assign(g, { updateAgentFeed: () => {}, removeAgentFeed: () => {} });
    const stay = async (message: string) => {
      g.apiPost = async () => ({ json: async () => ({ message }) });
      try { await g.onAgentStayInline("op_1"); } finally { g.apiPost = async () => ({ ok: true }); }
      await settled();
    };
    await stay("compare two phones");
    await send(WORDS, [FILE]);
    await stay(LIST + WORDS);
    expect(sent.map((f) => f.message)).toEqual(["/discuss compare two phones", LIST + WORDS, `/discuss ${LIST}${WORDS}`]);
    expect(partsSent()).toEqual([["compare two phones"], [WORDS], [WORDS]]);
  });
});
