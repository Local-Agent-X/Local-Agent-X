import { describe, expect, it } from "vitest";
import { normalizeCommand, quickCommand, runQuickCommand, type QuickCommandDeps } from "./quick-commands.js";

function fakeDeps(over: Partial<QuickCommandDeps> = {}) {
  const seen = { pressed: [] as string[][], events: [] as string[], rows: [] as unknown[], said: "" };
  const deps: QuickCommandDeps = {
    computerAllowed: () => true,
    pressKeys: async (keys) => { seen.pressed.push(keys); },
    addToChat: (_s, rows) => { seen.rows.push(...rows); },
    emit: (_s, e) => { seen.events.push(e.type); if (e.type === "stream") seen.said = String(e.delta); },
    log: () => {},
    ...over,
  };
  return { deps, seen };
}

describe("drive mode's fast-path commands", () => {
  it("reads what speech recognition hands over: case, punctuation, a filler word, please", () => {
    expect(normalizeCommand("Down.")).toBe("down");
    expect(normalizeCommand("Okay, pause.")).toBe("pause");
    expect(normalizeCommand("Next one, please!")).toBe("next one");
    expect(quickCommand("Down.")?.keys).toEqual(["down"]);
    expect(quickCommand("Pause.")?.keys).toEqual(["playpause"]);
    expect(quickCommand("Play.")?.keys).toEqual(["playpause"]);
  });

  it("leaves words whose key depends on the page to the model: back and forward", () => {
    for (const words of ["Go back.", "back", "go forward", "Forward."]) expect(quickCommand(words)).toBeNull();
  });

  it("is whole commands only: a task with more words goes to the model", () => {
    expect(quickCommand("scroll down to the comments")).toBeNull();
    expect(quickCommand("open the calculator")).toBeNull();
    expect(quickCommand("pause the music and open spotify")).toBeNull();
  });

  it("presses the key, tells the orb as a turn would, and adds the exchange to the chat", async () => {
    const { deps, seen } = fakeDeps();
    expect(await runQuickCommand("drive-1", "Down.", deps)).toBe(true);
    expect(seen.pressed).toEqual([["down"]]);
    expect(seen.events).toEqual(["chat_op_started", "tool_start", "tool_end", "stream", "done"]);
    expect(seen.said).toBe("Pressed Down.");
    expect(seen.rows).toEqual([
      { role: "user", content: "Down." },
      { role: "assistant", content: "Pressed Down. (fast path: pressed down without a model turn)" },
    ]);
  });

  it("only in a drive chat, and only with computer control on", async () => {
    const other = fakeDeps();
    expect(await runQuickCommand("default", "Down.", other.deps)).toBe(false);
    expect(other.seen.pressed).toEqual([]);
    const off = fakeDeps({ computerAllowed: () => false });
    expect(await runQuickCommand("drive-1", "Down.", off.deps)).toBe(false);
    expect(off.seen.pressed).toEqual([]);
  });

  it("a press that fails says so, and is still not handed to the model as new words", async () => {
    const { deps, seen } = fakeDeps({ pressKeys: async () => { throw new Error("no input permission"); } });
    expect(await runQuickCommand("drive-1", "pause", deps)).toBe(true);
    expect(seen.said).toBe("Couldn't press playpause: no input permission");
  });
});
