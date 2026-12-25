// @vitest-environment happy-dom
//
// The App IDE status bar shows tool arguments, error text and agent progress,
// all of which can carry words taken from a web page. They are drawn as text.
// The page scripts are evaluated verbatim, in app.html's order, and driven
// through the real chat-WS listener and the real agent poll.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");

const PLANTED = "<img src=x onerror=alert(1)><b>bold</b> &amp; \"q\"";
const SESSION = "ide-session";

type Agent = { id: string; name?: string; status: string; progress?: string };

function loadIde(agents: Agent[] = []) {
  let onMessage: ((e: { data: string }) => void) | null = null;
  const chatWs = {
    addEventListener: (_type: string, fn: (e: { data: string }) => void) => { onMessage = fn; },
    removeEventListener: () => {},
  };
  const files = ["shared-escape.js", "chat-tool-cards.js", "chat-helpers.js", "apps-ide-messaging.js", "apps-ide.js", "apps-ide-ws.js", "apps-ide-tools-files.js", "apps-ide-agents.js"];
  const ide = new Function(
    "chatWs", "API", "AUTH_TOKEN", "fetch",
    `${files.map(read).join("\n")}
    _ideSessionId = ${JSON.stringify(SESSION)};
    ideAttachWsListener();
    return { ideSetStatus, idePollAgents, track: (id) => { _ideTrackedAgents[id] = { status: 'working' }; } };`,
  )(chatWs, "", "", async () => ({ ok: true, json: async () => agents })) as {
    ideSetStatus: (state: string, text: string) => void;
    idePollAgents: () => Promise<void>;
    track: (id: string) => void;
  };
  const send = (event: Record<string, unknown>) =>
    onMessage!({ data: JSON.stringify({ type: "event", sessionId: SESSION, event }) });
  return { ...ide, send };
}

const bar = () => document.getElementById("ide-status-bar")!;

/** The bar holds the dot, the text and (working only) the timer; nothing the text brought. */
function expectDrawn(text: string, dotClass: string, timer: boolean) {
  expect(bar().querySelector(".ide-status-text")!.textContent).toBe(text);
  expect([...bar().querySelectorAll("*")].map((el) => el.className))
    .toEqual([dotClass, "ide-status-text", ...(timer ? ["ide-timer"] : [])]);
  expect(bar().querySelector("#ide-timer") !== null).toBe(timer);
}

beforeEach(() => { document.body.innerHTML = '<div id="ide-status-bar"></div><div id="ide-chat-messages"></div>'; });

describe("App IDE status bar", () => {
  it.each([
    ["working", "ide-status-dot pulse", true],
    ["done", "ide-status-dot done", false],
    ["error", "ide-status-dot error", false],
    ["ready", "ide-status-dot", false],
  ])("%s: markup in the text shows literally, beside the dot and timer", (state, dotClass, timer) => {
    loadIde().ideSetStatus(state, PLANTED);
    expectDrawn(PLANTED, dotClass, timer);
  });

  it("a tool call's arguments are drawn as text", () => {
    loadIde().send({ type: "tool_start", toolName: "browser", args: { action: "navigate", url: PLANTED } });
    expectDrawn(`Opening ${PLANTED}...`, "ide-status-dot pulse", true);
  });

  it("a turn's error message is drawn as text", () => {
    loadIde().send({ type: "error", message: PLANTED });
    expectDrawn(PLANTED, "ide-status-dot error", false);
  });

  it("an agent's name and progress are drawn as text", async () => {
    const ide = loadIde([{ id: "a1", name: "<i>Ann</i>", status: "working", progress: PLANTED }]);
    ide.track("a1");
    await ide.idePollAgents();
    expectDrawn(`<i>Ann</i>: ${PLANTED}`, "ide-status-dot pulse", true);
  });
});
