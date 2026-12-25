// @vitest-environment happy-dom
// The reply's step list and recap in the desktop chat (chat-progress.js): the list is
// the newest metadata.plan any task tool carried, the recap is wrap_up's
// metadata.wrapUp, an answer button sends its words as the next message, and the two
// bookkeeping tools are kept out of the activity group.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, unknown>;
type Step = { text: string; status: string };
type Wrap = { recap: string; ask?: string; actions?: string[]; open?: string };
type Progress = {
  isProgressTool: (name: string) => boolean;
  planOf: (events: unknown[]) => Step[] | null;
  wrapUpOf: (events: unknown[]) => Wrap | null;
  renderPlanList: (steps: Step[]) => HTMLElement;
  renderWrapUp: (wrap: Wrap) => HTMLElement;
  sessionOffersOf: (events: unknown[]) => Offer[];
  renderSessionOffer: (offer: Offer) => HTMLElement;
  renderReplyClose: (body: HTMLElement, events: unknown[], turnEnd: string | null) => void;
};
type Offer = { title: string; brief: string };

let p: Progress;

beforeEach(() => {
  g.esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const src = readFileSync(join(here, "../public/js/chat-progress.js"), "utf8");
  // eslint-disable-next-line no-new-func
  p = new Function(`${src}; return { isProgressTool, planOf, wrapUpOf, renderPlanList, renderWrapUp, sessionOffersOf, renderSessionOffer, renderReplyClose };`)() as Progress;
  document.body.innerHTML = '<textarea id="msg-input"></textarea>';
});

describe("the reply's step list", () => {
  it("is the newest list any task tool carried", () => {
    const events = [
      { type: "end", name: "update_plan", metadata: { plan: [{ text: "Read", status: "in_progress" }, { text: "Fix", status: "pending" }] } },
      { type: "end", name: "edit", metadata: {} },
      { type: "end", name: "update_plan", metadata: { plan: [{ text: "Read", status: "completed" }, { text: "Fix", status: "in_progress" }] } },
    ];
    expect(p.planOf(events)!.map((s) => s.status)).toEqual(["completed", "in_progress"]);
    expect(p.planOf([{ type: "end", name: "edit", metadata: {} }])).toBeNull();
  });

  it("draws each step with its mark and the done count", () => {
    const el = p.renderPlanList([{ text: "Read <code>", status: "completed" }, { text: "Fix", status: "in_progress" }]);
    expect(el.querySelector(".chat-plan-head")!.textContent).toContain("1 of 2");
    expect(el.querySelectorAll(".chat-plan-step.completed")).toHaveLength(1);
    expect(el.querySelector("code")).toBeNull();
    expect(el.textContent).toContain("Read <code>");
  });
});

describe("a turn that ended before finishing", () => {
  const plan = (statuses: string[]) => [{ type: "end", name: "update_plan", metadata: {
    plan: statuses.map((status, i) => ({ text: ["Build", "Finish gates", "Walkthrough"][i], status })),
  } }];
  const close = (events: unknown[], turnEnd: string | null) => {
    const body = document.createElement("div");
    document.body.appendChild(body);
    p.renderReplyClose(body, events, turnEnd);
    return body;
  };

  it("draws the step it was on as stopped, and says where it stopped and how to pick up", () => {
    const send = vi.fn();
    g.sendMessage = send;
    const body = close(plan(["completed", "in_progress", "pending"]), "error");
    expect(body.querySelector(".chat-plan-step.in_progress")).toBeNull();
    expect(body.querySelector(".chat-plan-step.stopped")!.textContent).toContain("Finish gates");
    const note = body.querySelector(".chat-cutoff")!;
    expect(note.textContent).toContain("Stopped by the error above, at “Finish gates”. Nothing is running now.");
    expect(note.textContent).toContain("Send “continue” to pick up from here.");
    note.querySelector("button")!.click();
    expect((document.getElementById("msg-input") as HTMLTextAreaElement).value).toBe("continue");
    expect(send).toHaveBeenCalledOnce();
  });

  it("names the next step when none was in progress, and says so after an error with no steps at all", () => {
    expect(close(plan(["completed", "pending", "pending"]), "stopped").querySelector(".chat-cutoff")!.textContent)
      .toContain("Stopped, at “Finish gates”.");
    expect(close([], "error").querySelector(".chat-cutoff")!.textContent).toContain("Stopped by the error above. Nothing is running now.");
  });

  it("adds nothing to a stop with no step left undone, a turn that reached its recap, or one that finished", () => {
    expect(close(plan(["completed", "completed", "completed"]), "stopped").querySelector(".chat-cutoff")).toBeNull();
    const wrapped = [...plan(["completed", "in_progress", "pending"]), { type: "end", name: "wrap_up", metadata: { wrapUp: { recap: "Done for now." } } }];
    const recapped = close(wrapped, "error");
    expect(recapped.querySelector(".chat-cutoff")).toBeNull();
    expect(recapped.querySelector(".chat-plan-step.in_progress")).not.toBeNull();
    const live = close(plan(["completed", "in_progress", "pending"]), null);
    expect(live.querySelector(".chat-cutoff")).toBeNull();
    expect(live.querySelector(".chat-plan-step.in_progress")).not.toBeNull();
  });
});

describe("the recap", () => {
  it("draws the recap and question, and a button sends its words as the next message", () => {
    const send = vi.fn();
    g.sendMessage = send;
    const el = p.renderWrapUp({ recap: "Fixed it.", ask: "Push it?", actions: ["Yes, push", "Not now"] });
    document.body.appendChild(el);
    expect(el.querySelector(".chat-wrapup-ask")!.textContent).toBe("Push it?");
    const buttons = el.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.className).toContain("primary");
    buttons[0]!.click();
    expect((document.getElementById("msg-input") as HTMLTextAreaElement).value).toBe("Yes, push");
    expect(send).toHaveBeenCalledOnce();
  });

  it("links the document the recap is about, and the link opens it beside the chat", () => {
    const showDoc = vi.fn();
    (window as unknown as Record<string, unknown>).laxOverview = { showDoc };
    const el = p.renderWrapUp({ recap: "The plan is ready.", ask: "Approve it?", actions: ["Approve"], open: "spec/plan.md" });
    const link = el.querySelector<HTMLButtonElement>("[data-wrapup-doc]")!;
    expect(link.textContent).toBe("Read spec/plan.md");
    link.click();
    expect(showDoc).toHaveBeenCalledWith("spec/plan.md");
    expect(el.querySelector(".chat-wrapup-question button")).not.toBeNull();
    expect(p.renderWrapUp({ recap: "Done." }).querySelector("[data-wrapup-doc]")).toBeNull();
    delete (window as unknown as Record<string, unknown>).laxOverview;
  });

  it("draws the recap as the reply's closing text, through the reply's markdown, and boxes only the question", () => {
    g.md = (s: string) => `<p>${String(s).replace(/`([^`]+)`/g, "<code>$1</code>")}</p>`;
    const el = p.renderWrapUp({ recap: "Renamed `area` in 3 files; `tsc` passes.", ask: "Push it?", actions: ["Yes"] });
    expect(el.querySelector(".chat-wrapup-recap code")!.textContent).toBe("area");
    expect(el.querySelector(".chat-wrapup-question .chat-wrapup-ask")!.textContent).toBe("Push it?");
    expect(el.querySelector(".chat-wrapup-question button")).not.toBeNull();
    expect(p.renderWrapUp({ recap: "Done." }).querySelector(".chat-wrapup-question")).toBeNull();
    delete g.md;
  });

  it("draws no buttons without a question", () => {
    expect(p.renderWrapUp({ recap: "Done.", actions: ["Yes"] }).querySelector("button")).toBeNull();
  });

  it("keeps update_plan and wrap_up out of the activity group, and nothing else", () => {
    expect(p.isProgressTool("update_plan")).toBe(true);
    expect(p.isProgressTool("wrap_up")).toBe(true);
    expect(p.isProgressTool("task_create")).toBe(false);
    expect(p.wrapUpOf([{ type: "end", name: "wrap_up", metadata: { wrapUp: { recap: "Done." } } }])).toEqual({ recap: "Done." });
  });
});

describe("a separate task offered its own chat", () => {
  const offer = { title: "Fix <b>Recents</b>", brief: "The sheet overlaps the dock. <img src=x onerror=alert(1)>" };

  it("lists every offer the turn made, and keeps session_start out of the activity group", () => {
    const events = [
      { type: "end", name: "session_start", metadata: { sessionOffer: offer } },
      { type: "end", name: "edit", metadata: {} },
      { type: "end", name: "session_start", metadata: { sessionOffer: { title: "Docs", brief: "Update the README." } } },
    ];
    expect(p.sessionOffersOf(events).map((o) => o.title)).toEqual(["Fix <b>Recents</b>", "Docs"]);
    expect(p.isProgressTool("session_start")).toBe(true);
  });

  it("shows the title and the whole brief as text, never as markup", () => {
    const el = p.renderSessionOffer(offer);
    expect(el.querySelector("b")).toBeNull();
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain("Fix <b>Recents</b>");
    expect(el.querySelector("details")!.hasAttribute("open")).toBe(true);
  });

  it("starts the chat on a tap, adds it to the list, then opens it", async () => {
    const chats: Array<Record<string, unknown>> = [];
    g.chats = chats;
    g.activeChat = { id: "origin" };
    g.saveChats = vi.fn();
    g.renderSidebar = vi.fn();
    const select = vi.fn();
    g.selectChat = select;
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, sessionId: "task-1", title: offer.title }) }));
    g.apiFetch = fetchMock;
    const el = p.renderSessionOffer(offer);
    const btn = el.querySelector("button")!;
    btn.click();
    await vi.waitFor(() => expect(btn.textContent).toBe("Open"));
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown[])[1] && ((fetchMock.mock.calls[0] as unknown[])[1] as { body: string }).body))).toEqual({ sessionId: "origin", title: offer.title, brief: offer.brief });
    expect(chats).toEqual([expect.objectContaining({ id: "task-1", startedFrom: "origin" })]);
    btn.click();
    expect(select).toHaveBeenCalledWith("task-1");
  });
});

describe("what a tap sends to the server", () => {
  it("names a recap's answer and an offer by the call that made them", async () => {
    const send = vi.fn();
    g.sendMessage = send;
    const body = document.createElement("div");
    const posts: Array<Record<string, unknown>> = [];
    Object.assign(g, { chats: [], activeChat: { id: "chat-1" }, saveChats: () => {}, renderSidebar: () => {},
      apiFetch: async (_url: string, init: { body: string }) => { posts.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ ok: true, sessionId: "task-1", title: "T" }) }; } });
    p.renderReplyClose(body, [
      { type: "end", name: "session_start", toolCallId: "c1", metadata: { sessionOffer: { title: "T", brief: "B" } } },
      { type: "end", name: "wrap_up", toolCallId: "w1", metadata: { wrapUp: { recap: "Done.", ask: "Which?", actions: ["One", "Two"] } } },
    ], null);
    (body.querySelectorAll(".chat-wrapup-actions button")[1] as HTMLButtonElement).click();
    expect(send).toHaveBeenCalledWith({ fromApp: true, answer: { callId: "w1", option: 1 } });
    (body.querySelector(".chat-session-offer button") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ sessionId: "chat-1", toolCallId: "c1" });
  });
});
