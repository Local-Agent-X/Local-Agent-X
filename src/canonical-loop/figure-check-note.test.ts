// The figures check is one note on the reply it checked, updated in place and
// saved with the chat (figure-check-note.ts), not a separate line posted
// minutes after the "final" answer that vanished on reload (2026-11-24).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const lax = vi.hoisted(() => ({ dir: "" }));
vi.mock("../lax-data-dir.js", () => ({ getLaxDir: () => lax.dir }));

import { _resetFigureCheckNotesForTests, figureCheckOf, figureCheckStarted, figureCheckUpdate, lastFigureCheckText, setFigureCheckBroadcaster } from "./figure-check-note.js";
import { readReplyNotes } from "../memory/reply-notes.js";

let events: Array<{ sessionId: string; event: unknown }>;
beforeEach(() => {
  lax.dir = mkdtempSync(join(tmpdir(), "lax-figure-note-"));
  mkdirSync(join(lax.dir, "sessions")); // the session store makes it at boot
  _resetFigureCheckNotesForTests();
  events = [];
  setFigureCheckBroadcaster((sessionId, event) => events.push({ sessionId, event }));
});
afterEach(() => rmSync(lax.dir, { recursive: true, force: true }));

const saved = (sessionId: string) => readReplyNotes(join(lax.dir, "sessions"), sessionId);
/** What the check would say, shown or not: what the agent reports back. */
const said = (sessionId: string) => lastFigureCheckText(sessionId);

describe("the figures check's note on a reply", () => {
  it("a correction lands as one saved note, also sent live; the check's run up to it is not shown", () => {
    figureCheckStarted("chat-1", ["C:/work/app/report.html"]);
    expect(said("chat-1")).toBe("Checking the figures in report.html against their sources…");
    figureCheckUpdate("chat-1", "correcting", 2);
    expect(saved("chat-1")).toEqual([]);
    figureCheckUpdate("chat-1", "corrected", 2);
    const notes = saved("chat-1");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toEqual(expect.objectContaining({ status: "corrected", text: "Corrected 2 figures in report.html after this answer to match their sources." }));
    expect(events.map((e) => (e.event as { note: { status: string } }).note.status)).toEqual(["corrected"]);
    expect(events.every((e) => e.sessionId === "chat-1" && (e.event as { type: string }).type === "reply_note")).toBe(true);
  });

  // 2026-12-21: "Checked 4 of 364 figures … they match" sat under a reply that
  // only listed processes; a result that changes nothing for the user is not
  // put on the reply. The send guard and the agent still have it.
  it.each(["checking", "correcting", "confirmed", "unchecked", "held"] as const)("%s is recorded but neither saved nor sent", (status) => {
    figureCheckStarted("chat-h", ["/w/deck.pptx"]);
    if (status !== "checking") figureCheckUpdate("chat-h", status);
    expect(saved("chat-h")).toEqual([]);
    expect(events).toEqual([]);
    expect(figureCheckOf("/w/deck.pptx")).toBe(status);
    expect(said("chat-h")).toBeTruthy();
  });

  it("files that share a name are told apart by their folder, and a long list is cut short", () => {
    const runs = ["147", "148", "149", "150", "151"].map((n) => `C:/work/experiments/${n}/writeup.md`);
    figureCheckStarted("chat-n", runs);
    figureCheckUpdate("chat-n", "mismatch", 2);
    expect(saved("chat-n")[0].text).toBe("2 figures in 147/writeup.md, 148/writeup.md, 149/writeup.md and 2 more don't match their sources and couldn't be corrected automatically. Ask me to go through them.");
    figureCheckStarted("chat-n2", ["/w/a/deck.pptx", "/w/b/notes.md"]);
    figureCheckUpdate("chat-n2", "corrected", 1);
    expect(saved("chat-n2").at(-1)?.text).toBe("Corrected 1 figure in deck.pptx, notes.md after this answer to match their sources.");
  });

  it.each([
    ["confirmed", 0, "Checked the figures in report.html against their sources: they match."],
    ["mismatch", 1, "1 figure in report.html doesn't match their sources and couldn't be corrected automatically. Ask me to go through them."],
    ["mismatch", 3, "3 figures in report.html don't match their sources and couldn't be corrected automatically. Ask me to go through them."],
    ["unchecked", 0, "Couldn't check the figures in report.html against their sources."],
  ] as const)("%s (%i) reads: %s", (status, n, text) => {
    figureCheckStarted("chat-2", ["/w/report.html"]);
    figureCheckUpdate("chat-2", status, n);
    expect(said("chat-2")).toBe(text);
  });

  it("a file listed and found to hold no figures says so, not that they match", () => {
    figureCheckStarted("chat-none", ["/w/spec.md"]);
    figureCheckUpdate("chat-none", "confirmed", 0, { checked: 0, total: 0 });
    expect(said("chat-none")).toBe("No figures in spec.md to check against their sources.");
  });

  it("a result with no check on record (a restart in between) still lands, as a fresh note", () => {
    figureCheckUpdate("chat-3", "corrected", 1);
    expect(saved("chat-3")).toEqual([expect.objectContaining({ status: "corrected", text: "Corrected 1 figure after this answer to match their sources." })]);
  });

  it("the next check is a new note; the last one's result stays", () => {
    figureCheckStarted("chat-4", ["/w/a.html"]);
    figureCheckUpdate("chat-4", "corrected", 1);
    vi.useFakeTimers({ now: Date.now() + 60_000 });
    try {
      figureCheckStarted("chat-4", ["/w/a.html"]);
      figureCheckUpdate("chat-4", "mismatch", 1);
    } finally {
      vi.useRealTimers();
    }
    expect(saved("chat-4").map((n) => n.status)).toEqual(["corrected", "mismatch"]);
  });
});

describe("how much of the figures the note says were checked", () => {
  it.each([
    [{ checked: 16, total: 40 }, "Checked 16 of 40 figures in deck.pptx against their sources: they match. Ask me to check the rest."],
    [{ checked: 40, total: 40 }, "Checked all 40 figures in deck.pptx against their sources: they match."],
    [{ checked: 6, total: null }, "Checked 6 figures in deck.pptx against their sources: they match."],
    [{ checked: 1, total: 13, unverified: 8 }, "Checked 1 of 13 figures in deck.pptx against their sources: it matches. 8 others have no source to check them against. Ask me to check the rest."],
    [{ checked: 3, total: 4, unverified: 1 }, "Checked 3 of 4 figures in deck.pptx against their sources: they match. 1 other has no source to check it against."],
    [{ checked: 0, total: 9, unverified: 9 }, "None of the 9 figures looked at in deck.pptx has a source to check it against."],
  ])("confirmed, %o", (coverage, text) => {
    figureCheckStarted("chat-c", ["C:/work/deck.pptx"], true);
    figureCheckUpdate("chat-c", "confirmed", 0, coverage);
    expect(said("chat-c")).toBe(text);
  });

  it("a check that found no source for any figure says so, not that it could not run", () => {
    figureCheckStarted("chat-u", ["C:/work/plan.md"], true);
    figureCheckUpdate("chat-u", "unchecked", 0, { checked: 0, total: 13, unverified: 9 });
    expect(said("chat-u")).toBe("None of the 9 figures looked at in plan.md has a source to check it against. Ask me to check the rest.");
  });

  it("figures the run's own commands printed are named as its calculations, never as matching", () => {
    figureCheckStarted("chat-sim", ["C:/work/writeup.md"]);
    figureCheckUpdate("chat-sim", "confirmed", 0, { checked: 0, total: 9, computed: 9 });
    expect(said("chat-sim")).toBe("9 figures in writeup.md came from the run's own calculations: no outside source to check them against.");
    figureCheckStarted("chat-sim2", ["C:/work/writeup.md"]);
    figureCheckUpdate("chat-sim2", "confirmed", 0, { checked: 4, total: 13, computed: 9 });
    expect(said("chat-sim2")).toBe("Checked 4 of 13 figures in writeup.md against their sources: they match. 9 others came from the run's own calculations.");
  });

  it("a correction keeps the count it started with, and says what is left", () => {
    figureCheckStarted("chat-d", ["C:/work/deck.pptx"], true);
    figureCheckUpdate("chat-d", "correcting", 2, { checked: 16, total: 40 });
    figureCheckUpdate("chat-d", "corrected", 2);
    expect(saved("chat-d").at(-1)?.text).toBe("Corrected 2 figures in deck.pptx to match their sources. 16 of 40 figures checked so far; ask me to check the rest.");
  });
});
