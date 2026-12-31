// projectSessionForUI collapses each assistant TURN into a single UI bubble
// carrying one consolidated `_tools` array — matching the live view's
// one-bubble-per-turn shape (promoteLiveToMessages). Regression guard for the
// "a little Agent-activity bar under every step" reload look: the projection
// used to flush a separate bubble at each intermediate text entry, so a turn
// that narrated between tool calls reloaded as several bars instead of one.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { projectSessionForUI } from "../src/memory/session-message-log.js";
import type { Session } from "../src/types.js";
import { recordMessageProvenance } from "../src/memory/session-message-provenance.js";

// Minimal message factories (loose typing — the projection only reads role,
// content, tool_calls, tool_call_id).
const user = (content: string) => ({ role: "user", content }) as never;
const asstText = (content: string) => ({ role: "assistant", content }) as never;
const asstCall = (id: string, name: string, args: Record<string, unknown> = {}) =>
  ({ role: "assistant", content: "", tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] }) as never;
const toolResult = (id: string, content: string) =>
  ({ role: "tool", tool_call_id: id, content }) as never;

const sess = (messages: unknown[]): Session => ({
  id: "s1", title: "t", createdAt: 0, updatedAt: 0, messages: messages as Session["messages"],
});

type UIAssistant = { role: string; content: string; _tools?: { type: string; name: string }[] };

describe("projectSessionForUI — one bubble + one tool bar per turn", () => {
  it("consolidates text→tool→text→tool→text into ONE bubble with all tools in order", () => {
    const s = sess([
      user("wire it up"),
      asstText("Fixing auth config and retesting."),
      asstCall("c1", "read", { path: "connector.ts" }),
      toolResult("c1", "ok"),
      asstCall("c2", "edit", { path: "auth.ts" }),
      toolResult("c2", "done"),
      asstText("Live API works. Checking items."),
      asstCall("c3", "http_request", { url: "/v3/items" }),
      toolResult("c3", "200 OK"),
      asstText("All set."),
    ]);

    const out = projectSessionForUI(s).messages as UIAssistant[];
    // user prompt + exactly ONE assistant bubble for the whole turn.
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"]);
    const asst = out[1];
    // All narration joined into one bubble.
    expect(asst.content).toBe("Fixing auth config and retesting.\n\nLive API works. Checking items.\n\nAll set.");
    // ONE _tools array with every call of the turn, in order.
    expect(asst._tools!.filter((t) => t.type === "start").map((t) => t.name)).toEqual(["read", "edit", "http_request"]);
  });

  it("a tools-only turn (no narration) still emits one bubble with the activity bar", () => {
    const s = sess([
      user("check it"),
      asstCall("c1", "bash", { command: "ls" }),
      toolResult("c1", "a\nb"),
    ]);
    const out = projectSessionForUI(s).messages as UIAssistant[];
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(out[1].content).toBe("");
    expect(out[1]._tools!.filter((t) => t.type === "start")).toHaveLength(1);
  });

  it("keeps turns separate — each user prompt starts a fresh single bubble", () => {
    const s = sess([
      user("one"),
      asstCall("c1", "read"),
      toolResult("c1", "x"),
      asstText("first done"),
      user("two"),
      asstText("second done"),
    ]);
    const out = projectSessionForUI(s).messages as UIAssistant[];
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(out[1]._tools!.filter((t) => t.type === "start")).toHaveLength(1);
    expect(out[1].content).toBe("first done");
    // Second turn had no tools → no bar.
    expect(out[3]._tools).toBeUndefined();
    expect(out[3].content).toBe("second done");
  });
});

// One bubble, in the turn's order. Every call of a two-hour turn was drawn in
// one group under all of its text, so the pictures the calls looked at piled up
// at the end (the owner, 2026-12-31: "all the screen shots are gathered at the
// end vs where they shoulda been in chat"). The row now carries the live page's
// own order: a block per step's text, and on each call the block it came after.
// Read back through the page's own segment rule (public/js/chat-turn-flow.js).
describe("projectSessionForUI: a reopened reply keeps the order the turn went in", () => {
  type Block = { id: string; type: string; text: string };
  type Start = { type: string; name: string; afterBlock?: string | null };
  type Row = { content: string; _blocks?: Block[]; _tools?: Start[] };
  const flow = readFileSync(new URL("../public/js/chat-turn-flow.js", import.meta.url), "utf8");
  const segmentsOf = new Function("window", `${flow.replace(/if \(typeof window[^\n]*_turnNowTicker[^\n]*/, "")}; return toolSegmentsOf;`)({}) as
    (blocks: Block[] | undefined) => { of(t: Start): number };
  /** The reply top to bottom: each text, and each run of calls where the page draws it. */
  const drawn = (row: Row): string[] => {
    const blocks = row._blocks ?? [];
    const segments = segmentsOf(blocks);
    const calls = (seg: number) => (row._tools ?? []).filter((t) => t.type === "start" && segments.of(t) === seg).map((t) => t.name);
    return [...calls(0), ...blocks.flatMap((b, i) => [b.text, ...calls(i + 1)])];
  };
  const rowOf = (messages: unknown[]) => projectSessionForUI(sess(messages)).messages[1] as Row;

  it("draws each run of calls between the words it ran between", () => {
    const row = rowOf([
      user("add rain"),
      asstCall("c0", "read"), toolResult("c0", "x"),
      asstText("Checking the renderer."),
      asstCall("c1", "screenshot"), toolResult("c1", "shot"),
      asstCall("c2", "bash"), toolResult("c2", "ok"),
      asstText("Particles spawn but do not render."),
      asstCall("c3", "screenshot"), toolResult("c3", "shot"),
      asstText("Done."),
    ]);
    expect(drawn(row)).toEqual([
      "read", "Checking the renderer.", "screenshot", "bash",
      "Particles spawn but do not render.", "screenshot", "Done.",
    ]);
    // The joined text is unchanged: the phone and read-aloud read it.
    expect(row.content).toBe("Checking the renderer.\n\nParticles spawn but do not render.\n\nDone.");
  });

  it("a step that speaks and calls in one row puts its words above its calls", () => {
    const row = rowOf([
      user("go"),
      { role: "assistant", content: "Let me look.", tool_calls: [{ id: "c1", function: { name: "view_image", arguments: "{}" } }] },
      toolResult("c1", "seen"),
      asstText("It is dark."),
    ]);
    expect(drawn(row)).toEqual(["Let me look.", "view_image", "It is dark."]);
  });

  it("a turn of only calls, or only text, carries no order to keep", () => {
    expect(rowOf([user("x"), asstCall("c1", "bash"), toolResult("c1", "ok")])._blocks).toBeUndefined();
    expect(rowOf([user("x"), asstText("hello")])._blocks).toBeUndefined();
  });

  it("the next turn starts its own order", () => {
    const out = projectSessionForUI(sess([
      user("one"), asstText("a"), asstCall("c1", "bash"), toolResult("c1", "ok"),
      user("two"), asstCall("c2", "read"), toolResult("c2", "ok"), asstText("b"),
    ])).messages as Row[];
    expect(drawn(out[1])).toEqual(["a", "bash"]);
    expect(drawn(out[3])).toEqual(["read", "b"]);
  });
});

// The reloaded card carries what the live tool_end carried: the result's
// metadata and the media file's name, off the row's carry, never the text.
describe("projectSessionForUI — the end event carries the row's metadata and media", () => {
  type EndEvent = { type: string; status?: string; metadata?: Record<string, unknown>; media?: { kind: string; name: string } };
  const endOf = (s: Session) => (projectSessionForUI(s).messages[1] as { _tools: EndEvent[] })._tools.find((t) => t.type === "end")!;

  it("metadata and media come off the carry; the absolute path never reaches the client", () => {
    const end = endOf(sess([
      user("draw it"),
      asstCall("c1", "generate_image", { prompt: "a dog" }),
      {
        role: "tool", tool_call_id: "c1", content: "Image generated!\nSaved: C:\\ws\\images\\dog.png",
        _status: "ok", _metadata: { duration_ms: 1200 },
        _media: { kind: "image", path: "C:\\ws\\images\\dog.png", mime: "image/png" },
      } as never,
    ]));
    expect(end.status).toBe("ok");
    expect(end.metadata).toEqual({ duration_ms: 1200 });
    expect(end.media).toEqual({ kind: "image", name: "dog.png" });
    expect(JSON.stringify(end.media)).not.toContain("C:\\\\ws");
  });

  it("the pictures a look tool showed the model reach the reloaded card by name", () => {
    const pictures = ["shown-0123456789abcdef0123456789abcdef.png"];
    const end = endOf(sess([
      user("check the screenshot"),
      asstCall("c1", "view_image", { path: "shot.png" }),
      { role: "tool", tool_call_id: "c1", content: "Image loaded: shot.png", _status: "ok", _metadata: { pictures } } as never,
    ]));
    expect(end.metadata).toEqual({ pictures });
  });

  it("a refusal's block scalars lie over its metadata, so the notice still keys on the layer", () => {
    const end = endOf(sess([
      user("send it"),
      asstCall("c1", "bash", { command: "curl x" }),
      {
        role: "tool", tool_call_id: "c1", content: "[blocked, layer=\"data-lineage\"]\nrefused",
        _status: "blocked", _metadata: { exit_code: 1, layer: "data-lineage", recovery: "Ask.", clearable: "declassify" },
        _block: { layer: "data-lineage", reason: "refused", recovery: "Ask.", clearable: "declassify", scope: "session-memory", notice: "declassify-card" },
      } as never,
    ]));
    expect(end.status).toBe("blocked");
    expect(end.metadata).toMatchObject({ exit_code: 1, layer: "data-lineage", clearable: "declassify", scope: "session-memory" });
    expect(end.media).toBeUndefined();
  });

  it("a row written before the carry held them has neither, like before", () => {
    const end = endOf(sess([user("x"), asstCall("c1", "read"), toolResult("c1", "ok")]));
    expect(end.metadata).toBeUndefined();
    expect(end.media).toBeUndefined();
  });
});

describe("projectSessionForUI — when each message was said", () => {
  it("dates a user message and the turn's bubble by their log rows, without touching the stored message", () => {
    const u = user("hi");
    const a1 = asstCall("c1", "read");
    const a2 = asstText("done");
    recordMessageProvenance(u, { createdAt: "2026-10-22T10:00:00.000Z" });
    recordMessageProvenance(a1, { createdAt: "2026-10-22T10:00:05.000Z" });
    recordMessageProvenance(a2, { createdAt: "2026-10-22T10:01:00.000Z" });
    const out = projectSessionForUI(sess([u, a1, toolResult("c1", "ok"), a2])).messages as Array<{ _at?: number }>;
    expect(out[0]._at).toBe(Date.parse("2026-10-22T10:00:00.000Z"));
    expect(out[1]._at).toBe(Date.parse("2026-10-22T10:00:05.000Z"));
    expect((u as { _at?: number })._at).toBeUndefined();
  });

  it("leaves a message undated when its recorded time is known to be wrong", () => {
    const u = user("old");
    recordMessageProvenance(u, { createdAt: "2026-10-01T00:00:00.000Z", timeUnknown: true });
    const out = projectSessionForUI(sess([u])).messages as Array<{ _at?: number }>;
    expect(out[0]._at).toBeUndefined();
  });
});

// The "Continue in Code mode" button was drawn only by the live code_handoff
// event, so a reloaded chat lost it and the only way into Code mode left was
// a fork of the whole chat with no brief and no project (2026-11-20).
describe("projectSessionForUI — a code_handoff offer survives a reload", () => {
  const handoffResult = (id: string, status: string, metadata?: Record<string, unknown>) =>
    ({ role: "tool", tool_call_id: id, content: "Offered", _status: status, ...(metadata ? { _metadata: metadata } : {}) }) as never;
  type WithNotices = UIAssistant & { _notices?: unknown[] };

  it("rebuilds the notice from the result's handoff metadata", () => {
    const out = projectSessionForUI(sess([
      user("move it to code mode"),
      asstCall("h1", "code_handoff", { folder: "C:/repo", brief: "C:/repo/docs/handoff/x.md" }),
      handoffResult("h1", "ok", { handoff: { folder: "C:/repo", brief: "docs/handoff/x.md" } }),
      asstText("There's a button under this reply."),
    ])).messages as WithNotices[];
    expect(out[1]._notices).toEqual([{ id: "ch-h1", kind: "handoff", folder: "C:/repo", brief: "docs/handoff/x.md", status: "offered" }]);
  });

  it("falls back to the call's own paths for a row recorded before the metadata", () => {
    const out = projectSessionForUI(sess([
      user("move it"),
      asstCall("h2", "code_handoff", { folder: "C:/repo", brief: "C:/repo/docs/handoff/y.md" }),
      handoffResult("h2", "ok"),
    ])).messages as WithNotices[];
    expect(out[1]._notices).toEqual([{ id: "ch-h2", kind: "handoff", folder: "C:/repo", brief: "C:/repo/docs/handoff/y.md", status: "offered" }]);
  });

  it("offers nothing for a refused handoff or another tool", () => {
    const out = projectSessionForUI(sess([
      user("move it"),
      asstCall("h3", "code_handoff", { folder: "C:/repo", brief: "../outside.md" }),
      handoffResult("h3", "error"),
      asstCall("r1", "read", { folder: "C:/repo", brief: "x" }),
      toolResult("r1", "ok"),
    ])).messages as WithNotices[];
    expect(out[1]._notices).toBeUndefined();
  });
});
