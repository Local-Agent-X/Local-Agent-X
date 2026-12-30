/**
 * Which screenshots leave the view, and when. The rows come from the real
 * dispatcher (screenshot-op.test-helper.ts); what each provider is then sent
 * is supersede-screenshots.providers.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setAriRequired } from "../../ari-kernel/state.js";
import { compactionTriggers } from "../../context-manager/compaction-policy.js";
import { getContextStatus } from "../../context-manager/status.js";
import { isElidedToolResult } from "../../harness-text.js";
import type { TurnInput } from "../adapter-contract.js";
import type { CanonicalMessage } from "../contract-types.js";
import { readOpMessages } from "../store.js";
import { compactHistory, forceCompactNext } from "./compact-history.js";
import { extractToolResultText, toolResultImages } from "./content-extract.js";
import { _resetPrunedBoundaries, pruneToolRounds } from "./prune-tool-rounds.js";
import { picturesOnRow, pictureTokens, TOKENS_PER_PICTURE } from "./row-pictures.js";
import { allowComputerControl, bytesOf, MODEL_OF, PictureOp } from "./screenshot-op.test-helper.js";
import { _resetScreenshotPins, screenshotDropRule, screenshotsLeftOut, SUPERSEDED_SCREENSHOT_NOTE } from "./supersede-screenshots.js";

const results = (input: TurnInput) => input.messages.filter((m) => m.role === "tool_result");
/** The names of the pictures the view still carries, of those asked about. */
const shows = (input: TurnInput, ...names: string[]) => {
  const sent = JSON.stringify(input.messages);
  return names.filter((n) => sent.includes(bytesOf(n)));
};
const stored = (op: PictureOp) => readOpMessages(op.op.id) as unknown as CanonicalMessage[];
const MONITOR = { id: "monitor 0" };

beforeAll(async () => { setAriRequired(false); await allowComputerControl(); });
afterAll(() => setAriRequired(true));
beforeEach(() => { _resetScreenshotPins(); _resetPrunedBoundaries(); });

describe("which screenshots a newer one replaces", () => {
  it("one of the same screen, whichever tool took it; the row keeps its text, status and metadata", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "screen_capture", picture: "a", screen: MONITOR, text: "Captured monitor 1." });
    await task.step({ tool: "computer", picture: "b", screen: MONITOR, text: "Clicked." });
    const input = await task.input();
    expect(shows(input, "a", "b")).toEqual(["b"]);
    const [old, kept] = results(input);
    expect(extractToolResultText(old.content)).toContain("Captured monitor 1.");
    expect(extractToolResultText(old.content).endsWith(`\n${SUPERSEDED_SCREENSHOT_NOTE}`)).toBe(true);
    const row = stored(task).filter((m) => m.role === "tool_result")[0].content as Record<string, unknown>;
    expect(old.content).toEqual({ ...row, result: extractToolResultText(old.content) });
    expect(row.status).toBe("ok");
    expect(toolResultImages(kept.content)).toHaveLength(1);
  });

  it("never one of another screen: the browser, a device, another monitor, another phone", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "screen_capture", picture: "m0", screen: MONITOR });
    await task.step({ tool: "screen_capture", picture: "m1", screen: { id: "monitor 1" } });
    await task.step({ tool: "browser", picture: "page" });
    const names = ["m0", "m1", "page"];
    expect(shows(await task.input(), ...names)).toEqual(names);
    await task.step({ tool: "computer", picture: "m0-again", screen: MONITOR });
    expect(shows(await task.input(), ...names, "m0-again")).toEqual(["m1", "page", "m0-again"]);
  });

  it("a part seen up close never replaces the whole; a newer whole replaces both", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "screen_capture", picture: "whole", screen: MONITOR });
    await task.step({ tool: "computer", picture: "zoom", screen: { ...MONITOR, part: true } });
    expect(shows(await task.input(), "whole", "zoom")).toEqual(["whole", "zoom"]);
    await task.step({ tool: "computer", picture: "look", screen: MONITOR });
    expect(shows(await task.input(), "whole", "zoom", "look")).toEqual(["look"]);
  });

  it("not when the newer call brought no picture", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "screen_capture", picture: "a", screen: MONITOR });
    await task.step({ tool: "computer", text: "The screenshot after it failed." });
    expect(shows(await task.input(), "a")).toEqual(["a"]);
  });

  it("never a file the model opened, nor a picture the owner attached", async () => {
    const attached = { url: `data:image/jpeg;base64,${bytesOf("mine")}`, name: "mine.jpg" };
    const task = new PictureOp("local", { said: { text: "like this one", images: [attached] } });
    await task.step({ tool: "view_image", picture: "file-1" });
    await task.step({ tool: "view_image", picture: "file-2" });
    await task.step({ tool: "screen_capture", picture: "a", screen: MONITOR });
    await task.step({ tool: "screen_capture", picture: "b", screen: MONITOR });
    expect(shows(await task.input(), "mine", "file-1", "file-2", "a", "b")).toEqual(["mine", "file-1", "file-2", "b"]);
  });
});

describe("when they go", () => {
  it.each(["anthropic", "openai", "local"] as const)("%s: of several taken in one step only the last is ever sent", async (provider) => {
    const task = new PictureOp(provider);
    await task.step({ tool: "screen_capture", picture: "a", screen: MONITOR }, { tool: "screen_capture", picture: "b", screen: MONITOR }, { tool: "browser", picture: "page" });
    expect(shows(await task.input(), "a", "b", "page")).toEqual(["b", "page"]);
  });

  it("where a re-read is charged for, a batch that leaves more to read than it takes out waits", async () => {
    const task = new PictureOp("openai");
    for (let n = 0; n < 14; n++) await task.step({ tool: "screen_capture", picture: `p${n}`, chars: 8_000 }); // ~2,300 tokens a step beside the picture
    expect(shows(await task.input(), "p0", "p12", "p13")).toEqual(["p0", "p12", "p13"]);
  });

  it("they never reach the number a provider takes in one request, even where they wait for a rewrite", async () => {
    const task = new PictureOp("anthropic");
    for (let n = 0; n < 50; n++) await task.step({ tool: "browser", picture: `p${n}` });
    expect(shows(await task.input(), "p0", "p48", "p49")).toEqual(["p0", "p48", "p49"]);
    await task.step({ tool: "browser", picture: "p50" }); // fifty old ones, half of the hundred
    expect(shows(await task.input(), "p0", "p48", "p49", "p50")).toEqual(["p50"]);
  });

  describe("with a rewrite of the history", () => {
    const was = process.env.LAX_LLM_COMPACTION;
    beforeEach(() => { process.env.LAX_LLM_COMPACTION = "0"; });
    afterEach(() => { if (was === undefined) delete process.env.LAX_LLM_COMPACTION; else process.env.LAX_LLM_COMPACTION = was; });

    it("they go when the view is cut, and stay gone after it", async () => {
      const task = new PictureOp("anthropic");
      for (let n = 0; n < 6; n++) await task.step({ tool: "browser", picture: `p${n}` });
      expect(shows(await task.input(), "p0", "p4", "p5")).toEqual(["p0", "p4", "p5"]);
      forceCompactNext(task.op.id);
      expect(shows(await task.input(), "p0", "p4", "p5")).toEqual(["p5"]);
      const after = await task.input();
      expect(shows(after, "p0", "p4", "p5")).toEqual(["p5"]);
      await task.step({ tool: "browser", picture: "p6" });
      const next = await task.input();
      expect(shows(next, "p4", "p5", "p6")).toEqual(["p5", "p6"]);
      expect(next.messages.slice(0, after.messages.length)).toEqual(after.messages);
    });

    it("they go with a batch of old tool output, and no later step changes what that one sent", async () => {
      const task = new PictureOp("anthropic");
      let before: TurnInput | null = null;
      let batches = 0;
      for (let n = 0; n < 40; n++) {
        await task.step({ tool: "screen_capture", picture: `p${n}`, chars: 24_000 });
        const input = await task.input();
        const stubs = (i: TurnInput) => results(i).filter((m) => isElidedToolResult(extractToolResultText(m.content))).length;
        if (before && stubs(input) > stubs(before)) {
          batches++;
          expect(results(input).filter((m) => picturesOnRow(m) > 0), `step ${n}`).toHaveLength(1);
        } else if (before) {
          expect(input.messages.slice(0, before.messages.length), `step ${n}`).toEqual(before.messages);
        }
        before = input;
      }
      expect(batches).toBeGreaterThan(0);
    });
  });
});

describe("a view's size counts the pictures it sends", () => {
  it("each as a picture, not by its bytes, and not when it is left out", async () => {
    const task = new PictureOp("anthropic");
    await task.step({ tool: "browser", picture: "a" });
    await task.step({ tool: "browser", picture: "b" });
    const rows = stored(task);
    expect(pictureTokens(rows)).toBe(2 * TOKENS_PER_PICTURE);
    const first = rows.find((m) => m.role === "tool_result")!.messageId;
    expect(pictureTokens(rows, new Set([first]))).toBe(TOKENS_PER_PICTURE);
    expect(pictureTokens([{ messageId: "u", role: "user", content: { text: "", images: [{}, {}] } }])).toBe(2 * TOKENS_PER_PICTURE);
  });

  it("so a few large screenshots do not make a prune batch", () => {
    const rows: CanonicalMessage[] = [{ messageId: "u0", role: "user", content: { text: "go" } }];
    for (let i = 0; i < 14; i++) {
      rows.push({ messageId: `a${i}`, role: "assistant", content: { text: "", toolCalls: [{ id: `c${i}`, name: "view_image", arguments: "{}" }] } });
      rows.push({ messageId: `t${i}`, role: "tool_result", content: { toolCallId: `c${i}`, result: { text: "ok", images: [{ mime: "image/jpeg", b64: "A".repeat(200_000) }] } } });
    }
    expect(pruneToolRounds(rows).batchTaken).toBe(false);
    expect(pruneToolRounds([...rows.slice(0, 1), ...rows.slice(1).map((m) => ({ ...m, messageId: `x${m.messageId}` })), ...rows.slice(1)]).batchTaken).toBe(true); // 22 old ones, 33,000 tokens
  });

  it("and old ones go before a summary is made to free the room they take", async () => {
    const task = new PictureOp("anthropic");
    for (let n = 0; n < 12; n++) await task.step({ tool: "browser", picture: `p${n}` });
    const rows = stored(task);
    const model = MODEL_OF.anthropic;
    const { maxTokens } = getContextStatus([], model, undefined, "cli");
    // Full past "Compact at" with the twelve pictures, and under it without them.
    const baseline = Math.floor((maxTokens * compactionTriggers(maxTokens).compactAt) / 100) - 10_000;
    const screenshots = screenshotsLeftOut(rows, screenshotDropRule(task.op, model), task.op.id);
    expect(screenshots.waiting.size).toBe(11);
    const out = await compactHistory(rows, model, null, task.op.id, baseline, false, "cli", screenshots);
    expect(out.rewritten).toBe(true);
    expect(out.compacted).toBe(false); // nothing summarized
    expect(out.messages).toBe(rows);
  });

  it("and a step's measured size still counts for the next one while the same ones are left out", async () => {
    const task = new PictureOp("openai");
    for (let n = 0; n < 12; n++) await task.step({ tool: "browser", picture: `p${n}` });
    const batch = await task.input();
    await task.step({ tool: "browser", picture: "p12" });
    const next = await task.input();
    expect(batch.viewCompacted).toBe(true);
    expect(batch.viewShape).toContain("~11:");
    expect(next.viewShape).toBe(batch.viewShape);
  });
});
