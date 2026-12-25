// @vitest-environment happy-dom
//
// Who is working on what, on the user's screen (ADR 0007 §4, §6): the chat
// window's pill, panel and banner, and the files under each worker's row.
// Read from GET /api/work-claims, re-read on a work_claims_changed frame.
// Which agents are in each other's files is not drawn anywhere.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const claimsJs = readFileSync(join(here, "../public/js/chat-agent-feeds-claims.js"), "utf8");
const miscJs = readFileSync(join(here, "../public/js/chat-ws-handler-misc.js"), "utf8");

const esc = (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
let rows: unknown[] = [];
let others: unknown[] = [];
let ownCopy: unknown = null;
let orchestrator: unknown = null;
const apiFetch = vi.fn(async (_url: string, _init?: unknown) => ({ ok: true, json: async () => ({ holders: rows, others, ownCopy, orchestrator }) }));

type Claims = {
  refreshWorkClaims: () => Promise<void>; workClaimAreasByOp: () => Record<string, string[]>;
  ownCopyAction: (a: string) => Promise<void>; orchestratorAction: (a: string) => Promise<void>;
  toggleAgentsPanel: (e?: unknown) => void; dismissAgentsClash: (what?: string) => void;
};
function load(): Claims {
  return new Function("esc", "apiFetch", "setInterval", `${claimsJs}
return { refreshWorkClaims, workClaimAreasByOp, ownCopyAction, orchestratorAction, toggleAgentsPanel, dismissAgentsClash };`)(esc, apiFetch, () => 0);
}

beforeEach(() => {
  document.body.innerHTML = `<div id="agent-feeds-list"></div><span id="other-agents-strip" style="display:none"></span><div id="agents-clash" style="display:none"></div>`;
  apiFetch.mockClear();
  others = [];
  ownCopy = null;
  orchestrator = null;
  (window as { activeChat?: unknown }).activeChat = null;
});

const strip = () => document.getElementById("other-agents-strip")!;
const banner = () => document.getElementById("agents-clash")!;
const buttons = (host: Element) => [...host.querySelectorAll("button")].map((b) => b.textContent);

// The chat window's strip: one pill in the toolbar's corner that opens a panel,
// and a banner only when another agent is in this chat's files or folder.
describe("the chat window's pill of the other agents in its project", () => {
  it("asks for this chat's project, counts the others in one pill and lists them in its panel", async () => {
    (window as { activeChat?: unknown }).activeChat = { id: "chat-me" };
    others = [
      { sessionId: "agent-1", kind: "worker", displayName: "Fix STT", task: "swap whisper", state: "active", areas: ["src/voice/stt.ts"], clashesWithMe: false },
      { sessionId: "chat-d", kind: "chat", displayName: "Docs", task: "", state: "idle", areas: [], clashesWithMe: false },
    ];
    const claims = load();
    await claims.refreshWorkClaims();
    expect(apiFetch.mock.calls[0][0]).toBe("/api/work-claims?session=chat-me");
    expect(strip().style.display).toBe("");
    const pill = strip().querySelector(".agents-pill")!;
    expect(pill.textContent).toContain("2 other agents here");
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(strip().querySelector(".agents-panel")).toBeNull();
    expect(banner().style.display).toBe("none");

    claims.toggleAgentsPanel();
    const agents = [...strip().querySelectorAll(".agents-panel .other-agent")];
    expect(agents).toHaveLength(2);
    expect(agents[0].textContent).toContain("Fix STT");
    expect(agents[0].textContent).toContain("worker · working now");
    expect(agents[0].querySelector("code")?.textContent).toBe("src/voice/stt.ts");

    // A click anywhere else closes it.
    document.dispatchEvent(new Event("click"));
    expect(strip().querySelector(".agents-panel")).toBeNull();
    expect(strip().querySelector(".agents-pill")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("raises a banner only for an agent in this chat's files, until it is dismissed", async () => {
    (window as { activeChat?: unknown }).activeChat = { id: "chat-me" };
    others = [{ sessionId: "agent-1", displayName: "Fix STT", task: "", state: "active", areas: ["src/voice/stt.ts"], clashesWithMe: true }];
    const claims = load();
    await claims.refreshWorkClaims();
    expect(strip().querySelector(".agents-pill")!.className).toContain("clash");
    expect(banner().style.display).toBe("");
    expect(banner().textContent).toContain("Fix STT is changing the same files as this chat (src/voice/stt.ts).");
    expect(buttons(banner())).toEqual(["Details", "Dismiss"]);

    claims.dismissAgentsClash();
    expect(banner().style.display).toBe("none");
    await claims.refreshWorkClaims();
    expect(banner().style.display).toBe("none");

    // A different clash comes up again.
    others = [...others, { sessionId: "chat-x", displayName: "Other", task: "", state: "active", areas: ["a.ts"], clashesWithMe: true }];
    await claims.refreshWorkClaims();
    expect(banner().textContent).toContain("Fix STT, Other are changing");
  });

  it("offers the chat its own copy from the banner when another chat writes the same folder, and merges it back from the panel", async () => {
    (window as { activeChat?: unknown }).activeChat = { id: "chat-me" };
    ownCopy = { copy: null, sharesFolderWith: ["Voice chat"] };
    const claims = load();
    await claims.refreshWorkClaims();
    expect(banner().textContent).toContain("Same folder as Voice chat");
    expect(buttons(banner())).toEqual(["Work in own copy", "Dismiss"]);

    ownCopy = { copy: { branch: "chat/ab12", baseBranch: "main" }, sharesFolderWith: [] };
    await claims.ownCopyAction("start");
    expect(apiFetch.mock.calls.some((c) => c[0] === "/api/work-claims/own-copy" && JSON.parse((c[1] as { body: string }).body).action === "start")).toBe(true);
    expect(banner().textContent).toContain("This chat now works in its own copy.");
    expect(strip().querySelector(".agents-pill")!.textContent).toContain("Own copy");
    claims.toggleAgentsPanel();
    expect(strip().querySelector(".agents-panel")!.textContent).toContain("chat/ab12");
    expect(buttons(strip().querySelector(".agents-panel-controls")!)).toEqual(["Merge back", "Leave"]);
    claims.dismissAgentsClash("note");
    expect(banner().style.display).toBe("none");
  });

  it("lets a chat take the orchestrator role, set model preferences and release it", async () => {
    (window as { activeChat?: unknown }).activeChat = { id: "chat-me" };
    orchestrator = { available: true, mine: false, heldBy: null, routing: "" };
    const claims = load();
    await claims.refreshWorkClaims();
    // Alone in a repo: a quiet pill that holds the Orchestrate button.
    expect(strip().querySelector(".agents-pill")).not.toBeNull();
    claims.toggleAgentsPanel();
    expect(strip().querySelector(".agents-panel")!.textContent).toContain("No other agents here right now.");
    expect(buttons(strip().querySelector(".agents-panel-controls")!)[0]).toContain("Orchestrate");

    orchestrator = { available: true, mine: true, heldBy: null, routing: "Codex for UI" };
    await claims.orchestratorAction("take");
    const sent = apiFetch.mock.calls.find((c) => c[0] === "/api/work-claims/orchestrator");
    expect(JSON.parse((sent![1] as { body: string }).body)).toEqual({ action: "take", sessionId: "chat-me" });
    expect(strip().querySelector(".agents-pill")!.textContent).toContain("Orchestrator");
    expect(strip().querySelector(".orchestrator-badge")?.textContent).toContain("Orchestrator");
    expect(buttons(strip().querySelector(".agents-panel-controls")!)).toEqual(["Models", "Release"]);

    // Another chat sees who holds it, and no button to take it by accident.
    orchestrator = { available: true, mine: false, heldBy: "Lead chat", routing: "" };
    await claims.refreshWorkClaims();
    expect(strip().textContent).toContain("Orchestrator: Lead chat");
    expect(strip().querySelector(".agents-panel-controls button")).toBeNull();
  });

  it("is hidden when the chat works alone outside a repo", async () => {
    (window as { activeChat?: unknown }).activeChat = { id: "chat-me" };
    await load().refreshWorkClaims();
    expect(strip().style.display).toBe("none");
    expect(banner().style.display).toBe("none");
  });
});

describe("who is working on what", () => {
  // The Agents tab listed every pair of agents in the same files under SAME
  // FILES, each row with a warning and the first line of its brief. Three
  // workers that each regenerated one docs file filled the tab with warnings
  // the owner could do nothing about (2026-12-24). The agents are told where
  // it happens; the user's screen keeps the files under each worker's row.
  it("draws no list and no warning for agents in each other's files", async () => {
    // Rows as an older server sent them, clash fields and all.
    rows = [
      { sessionId: "agent-1", opId: "op-1", kind: "worker", displayName: "worker S-a0902f", task: "How this harness works (not part of the problem)", state: "active", folder: "chunk-S-a0902f", areas: ["docs/codebase-map.md"], clashesWith: ["worker S-1a680a"], clashScope: "files" },
      { sessionId: "agent-2", opId: "op-2", kind: "worker", displayName: "worker S-1a680a", task: "How this harness works (not part of the problem)", state: "active", folder: "chunk-S-1a680a", areas: ["docs/codebase-map.md"], clashesWith: ["worker S-a0902f"], clashScope: "files" },
    ];
    const claims = load();
    await claims.refreshWorkClaims();
    expect(document.body.textContent).not.toMatch(/same files|same folder|How this harness works/i);
    expect(document.querySelector(".work-claim-clash, .work-claim-row, .work-claims")).toBeNull();
    expect(claims.workClaimAreasByOp()).toEqual({ "op-1": ["docs/codebase-map.md"], "op-2": ["docs/codebase-map.md"] });
  });

  it("the page has no place for such a list", () => {
    const appHtml = readFileSync(join(here, "../public/app.html"), "utf8");
    expect(appHtml).not.toContain('id="work-claims"');
    expect(claimsJs).not.toMatch(/SAME FILES<|clashesWith\b/);
  });

  it("re-reads when the server says a claim changed", () => {
    const refreshWorkClaims = vi.fn();
    const handleAgentFeedEvent = new Function("refreshWorkClaims", `${miscJs}\nreturn handleAgentFeedEvent;`)(refreshWorkClaims);
    handleAgentFeedEvent({ type: "work_claims_changed" });
    expect(refreshWorkClaims).toHaveBeenCalledTimes(1);
  });
});
