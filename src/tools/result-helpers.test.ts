import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { declined, blocked, err, ok, statusOf, parseStatusHeader, renderToolResultForModel, withNote, FAILURE_LEAD_CHARS, NOTED_FAILURE_ROOM } from "./result-helpers.js";
import { failureReason } from "./failure-signature.js";
import { capWithSpill } from "./result-spill.js";
import { MIN_RESULT_CAP_CHARS } from "../context-manager/tool-result-cap.js";
import { USER_HINTS } from "../types.js";

// Regression for the "declined" status (user said no to THIS call, distinct
// from a policy "blocked"). parseStatusHeader enumerates statuses explicitly,
// so a missing entry silently misreads every declined result as "ok"
// downstream — these tests pin the round-trip.
describe("declined tool-result status", () => {
  it("declined() builds an isError envelope with status 'declined'", () => {
    const r = declined("DECLINED by user: bash", { layer: "approval" });
    expect(r.status).toBe("declined");
    expect(r.isError).toBe(true);
    expect(statusOf(r)).toBe("declined");
  });

  it("parseStatusHeader round-trips a rendered declined result", () => {
    const r = declined("DECLINED by user: bash. Do not retry the same call.", {
      layer: "approval",
      userHint: USER_HINTS.declined,
    });
    const rendered = renderToolResultForModel(r);
    expect(rendered.startsWith("[declined")).toBe(true);
    expect(rendered).toContain(`User hint: ${USER_HINTS.declined}`);
    expect(parseStatusHeader(rendered)).toBe("declined");
  });

  it("declined stays distinct from blocked through render + parse", () => {
    const b = renderToolResultForModel(blocked("BLOCKED by profile: bash", { layer: "approval", recovery: "Ask the user." }));
    const d = renderToolResultForModel(declined("DECLINED by user: bash"));
    expect(parseStatusHeader(b)).toBe("blocked");
    expect(parseStatusHeader(d)).toBe("declined");
  });
});

// Two success renderings, each load-bearing: a bare ok() renders verbatim
// (grep's "No matches found." and the replayed tool message are matched from
// position 0), and the app tools' ok() carries an [ok] header (without it Grok
// re-verified finished work in a loop, 69cdccba3). One ok() for both breaks one.
describe("ok() success rendering", () => {
  it("renders a bare ok() verbatim and an err() with its header", () => {
    expect(renderToolResultForModel(ok("No matches found."))).toBe("No matches found.");
    expect(renderToolResultForModel(err("boom"))).toBe("[error]\nboom");
  });

  it("gives an app tool's success an [ok] header", async () => {
    const { ok: appOk } = await import("./app-tools/shared.js");
    expect(renderToolResultForModel(appOk("Pinned."))).toBe("[ok]\nPinned.");
  });
});

// The one way a note is put on a result. A note that led a failure was read as
// the failure by everything that takes a failure's opening for its reason.
describe("withNote — a note never stands in for a failure's own error", () => {
  const NOTE = "[note] something about the session the model has to be told on every result.";

  it("leads a result that worked, and one still running", () => {
    expect(withNote({ content: "[1] button Shake" }, NOTE).content).toBe(`${NOTE}\n\n[1] button Shake`);
    expect(withNote({ content: "started", status: "running" }, NOTE).content).toBe(`${NOTE}\n\nstarted`);
  });

  it("follows the first line of a failure, whatever kind of failure it is", () => {
    expect(withNote(err("Browser error: cup is not defined"), NOTE).content).toBe(`Browser error: cup is not defined\n\n${NOTE}`);
    expect(withNote({ content: "timed out\npartial reading", isError: true, status: "timeout" }, NOTE).content).toBe(`timed out\n\n${NOTE}\n\npartial reading`);
    const refused = withNote(blocked("Ref [13] not found", { layer: "unknown", recovery: "take a fresh observation" }), NOTE);
    expect(refused.content).toBe(`Ref [13] not found\n\n${NOTE}`);
    expect(refused.metadata?.recovery).toBe("take a fresh observation");
    expect(withNote(declined("not now"), NOTE).content.startsWith("not now")).toBe(true);
  });

  it("the reason read off a noted failure is the failure's, for any note", () => {
    for (const note of [NOTE, "⚠ a warning", "x".repeat(900)]) {
      expect(failureReason(withNote(err("SyntaxError: Unexpected token ')'\n    at eval"), note).content)).toBe("SyntaxError: Unexpected token ')'");
      const a = withNote(err("Blocked: script contains a restricted pattern"), note).content.slice(0, 200);
      const b = withNote(err("Browser error: evaluate exceeded 12000ms"), note).content.slice(0, 200);
      expect(a).not.toBe(b);
    }
  });

  it("moves only the first line, whole, and keeps every other line in order", () => {
    expect(withNote(err("first\nsecond\nthird"), NOTE, "\n").content).toBe(`first\n${NOTE}\nsecond\nthird`);
    expect(withNote(err("\n\nfirst\nsecond"), NOTE).content).toBe(`\n\nfirst\n\n${NOTE}\n\nsecond`);
  });

  // Behind a first line longer than the size budget the note was cut off with
  // the rest of the result. A line is never cut in two to make room for it.
  it("stays ahead of a first line too long to go first, so the size budget cannot cut it off", () => {
    const long = `Browser error: ${"word ".repeat(20_000)}`;
    const out = withNote(err(long), NOTE).content;
    expect(out).toBe(`${NOTE}\n\n${long}`);
    expect(capWithSpill(out, MIN_RESULT_CAP_CHARS)).toContain(NOTE);
    // The longest first line that goes ahead of this note, and one character more.
    const edge = "E".repeat(NOTED_FAILURE_ROOM - NOTE.length - 2);
    expect(withNote(err(edge), NOTE).content).toBe(`${edge}\n\n${NOTE}`);
    expect(withNote(err(`${edge}x`), NOTE).content).toBe(`${NOTE}\n\n${edge}x`);
    // Whatever goes first, the whole note is inside the smallest budget.
    expect(NOTED_FAILURE_ROOM).toBeLessThanOrEqual(MIN_RESULT_CAP_CHARS - 400);
    for (const content of [edge, `${edge}x`, `${edge}\n${"tail ".repeat(20_000)}`, `${edge}x\n${"tail ".repeat(20_000)}`]) {
      expect(capWithSpill(withNote(err(content), NOTE).content, MIN_RESULT_CAP_CHARS)).toContain(NOTE);
    }
    // A short first line goes first whatever the note's length.
    const huge = "n".repeat(NOTED_FAILURE_ROOM * 2);
    const short = "E".repeat(FAILURE_LEAD_CHARS);
    expect(withNote(err(short), huge).content.startsWith(`${short}\n\n`)).toBe(true);
    expect(withNote(err(`${short}x`), huge).content.startsWith(huge)).toBe(true);
  });

  it("changes nothing without a note", () => {
    const failed = err("Browser error: x");
    expect(withNote(failed, null)).toBe(failed);
    expect(withNote(failed, "")).toBe(failed);
    // A result with no text of its own is the note, with no gap after it.
    expect(withNote(err(""), NOTE).content).toBe(NOTE);
    expect(withNote({ content: "" }, NOTE).content).toBe(NOTE);
  });

  // A tripwire for the next note: text written ahead of a result's content by
  // hand leads a failure again. It reads the source for the one shape every
  // such site had (`${note}\n\n${result.content}`), so it catches that shape
  // and not every way of writing it.
  it("no tool, browser or dispatch file writes text ahead of a result's content by hand", () => {
    const AHEAD = /\$\{[^}`]+\}(?:\\n)+\$\{[^}`]*\b(?:result|finalResult|res|out)\.content\}/;
    const src = fileURLToPath(new URL("..", import.meta.url));
    const offenders: string[] = [];
    for (const folder of ["tools", "tool-execution", "browser"]) {
      for (const name of readdirSync(join(src, folder), { recursive: true }) as string[]) {
        if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
        if (AHEAD.test(readFileSync(join(src, folder, name), "utf-8"))) offenders.push(`${folder}/${name.replace(/\\/g, "/")}`);
      }
    }
    // verify-shell-deletes.ts turns a success into the failure it names: what
    // it writes first IS the error, not a note on one.
    expect(offenders).toEqual(["tool-execution/verify-shell-deletes.ts"]);
  });
});
