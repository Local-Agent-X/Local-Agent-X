/**
 * Which screenshots leave the view, and when. The rows come from the real
 * dispatcher (screenshot-op.test-helper.ts); what each provider is then sent
 * is supersede-screenshots.providers.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setAriRequired } from "../../ari-kernel/state.js";
import { compactionTriggers } from "../../context-manager/compaction-policy.js";
import * as compaction from "../../context-manager/compaction.js";
import * as status from "../../context-manager/status.js";
import { totalTokens } from "../../context-manager/token-estimation.js";
import { isElidedToolResult } from "../../harness-text.js";
import type { TurnInput } from "../adapter-contract.js";
import type { CanonicalMessage } from "../contract-types.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";
import type { ScreenShown } from "../../types.js";
import { lastTurnUsage } from "../op-usage.js";
import { readOpMessages } from "../store.js";
import { compactHistory, forceCompactNext, toChatParams } from "./compact-history.js";
import { extractToolResultText, toolResultImages } from "./content-extract.js";
import { _resetPrunedBoundaries, pruneToolRounds } from "./prune-tool-rounds.js";
import { picturesOnRow, pictureTokens, TOKENS_PER_PICTURE } from "./row-pictures.js";
import { allowComputerControl, bytesOf, MODEL_OF, PictureOp } from "./screenshot-op.test-helper.js";
import { _resetScreenshotPins, leftOutNote, screenshotBatch, screenshotsLeftOut } from "./supersede-screenshots.js";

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

const page = (address: string, path?: string): ScreenShown => ({ id: `tab 1 ${address}`, page: { id: `tab 1 ${address.split(/[?#]/)[0]}` }, ...(path ? { path } : {}) });
/** `count` pictures named `name`0, `name`1, ... of one screen, a step each. */
async function shots(task: PictureOp, name: string, count: number, screen: ScreenShown, tool = "browser"): Promise<string[]> {
  const names = Array.from({ length: count }, (_, i) => `${name}${i}`);
  for (const picture of names) await task.step({ tool, picture, screen });
  return names;
}

describe("which screenshots leave", () => {
  it("those a screen's three newest came after, whichever tool took them; the row keeps its text, status and metadata", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "screen_capture", picture: "a", screen: MONITOR, text: "Captured monitor 1." });
    const more = await shots(task, "m", 7, MONITOR, "computer");
    expect(shows(await task.input(), "a", ...more)).toEqual(["a", ...more]); // five old ones wait
    await task.step({ tool: "computer", picture: "b", screen: MONITOR });
    const input = await task.input();
    expect(shows(input, "a", ...more, "b")).toEqual(["m5", "m6", "b"]);
    const text = extractToolResultText(results(input)[0].content);
    expect(text).toContain("Captured monitor 1.");
    expect(text.endsWith(`\n${leftOutNote(undefined)}`)).toBe(true);
    const row = stored(task).filter((m) => m.role === "tool_result")[0].content as Record<string, unknown>;
    expect(results(input)[0].content).toEqual({ ...row, result: text });
    expect(row.status).toBe("ok");
  });

  it("the note names the saved file the picture can be seen in again", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "browser", picture: "a", screen: page("form", "C:/data/uploads/browser-screenshot-1.png") });
    await shots(task, "m", 8, page("form"));
    expect(extractToolResultText(results(await task.input())[0].content)).toContain("view_image on C:/data/uploads/browser-screenshot-1.png shows it again.");
  });

  it("two pages stay to be compared, and so do the desktop and the phone, however long the work on the second", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "browser", picture: "pageA", screen: page("https://a") });
    await task.step({ tool: "browser", picture: "phoneA", screen: page("https://a on a phone") });
    const work = await shots(task, "b", 20, page("https://b"));
    expect(shows(await task.input(), "pageA", "phoneA", ...work.slice(-3))).toEqual(["pageA", "phoneA", ...work.slice(-3)]);
  });

  it("a page before and after a change", async () => {
    const task = new PictureOp("custom");
    await shots(task, "early", 12, page("form"));
    await task.step({ tool: "browser", picture: "before", screen: page("form") });
    await task.step({ tool: "browser", picture: "after", screen: page("form") });
    expect(shows(await task.input(), "before", "after")).toEqual(["before", "after"]);
  });

  it("of many pages the three newest stay, and going back to one that went brings nothing back", async () => {
    const task = new PictureOp("local");
    for (let n = 0; n < 9; n++) await task.step({ tool: "browser", picture: `p${n}`, screen: page(`page ${n}`) });
    const all = Array.from({ length: 9 }, (_, n) => `p${n}`);
    expect(shows(await task.input(), ...all)).toEqual(["p6", "p7", "p8"]);
    await task.step({ tool: "browser", picture: "back", screen: page("page 0") });
    expect(shows(await task.input(), ...all, "back")).toEqual(["p6", "p7", "p8", "back"]);
  });

  it("never for a newer one of another screen: the browser, another monitor, another phone", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "screen_capture", picture: "m1", screen: { id: "monitor 1" } });
    await task.step({ tool: "android", picture: "phone", screen: { id: "android 1" } });
    await task.step({ tool: "browser", picture: "page", screen: page("a") });
    await shots(task, "m", 20, MONITOR, "computer");
    expect(shows(await task.input(), "m1", "phone", "page")).toEqual(["m1", "phone", "page"]);
  });

  it("a page whose address keeps changing keeps its three newest, and never pushes out the page it is compared with", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "browser", picture: "design", screen: page("https://design") });
    const work: string[] = [];
    for (let n = 0; n < 20; n++) work.push(...await shots(task, `w${n}-`, 1, page(`https://app?tab=${n}#state=${n}`)));
    expect(shows(await task.input(), "design", ...work)).toEqual(["design", ...work.slice(-8)]); // three kept, five old ones waiting
  });

  it("parts seen up close leave like any other, three kept, and never take the whole with them", async () => {
    const task = new PictureOp("local");
    await task.step({ tool: "screen_capture", picture: "whole", screen: MONITOR });
    const parts = await shots(task, "zoom", 9, { ...MONITOR, part: true }, "computer");
    expect(shows(await task.input(), "whole", ...parts)).toEqual(["whole", ...parts.slice(-3)]);
    await shots(task, "more", 40, { ...MONITOR, part: true }, "computer");
    expect(shows(await task.input(), "whole")).toEqual(["whole"]);
    await shots(task, "look", 9, MONITOR, "computer");
    expect(shows(await task.input(), "whole", "more39", "look0", "look5", "look6")).toEqual(["look5", "look6"]);
  });

  it("not for a newer call that brought no picture", async () => {
    const task = new PictureOp("local");
    const taken = await shots(task, "a", 3, MONITOR, "computer");
    for (let n = 0; n < 8; n++) await task.step({ tool: "computer", text: "The screenshot after it failed." });
    expect(shows(await task.input(), ...taken)).toEqual(taken);
  });

  it("never a file the model opened, nor a picture the owner attached", async () => {
    const attached = { url: `data:image/jpeg;base64,${bytesOf("mine")}`, name: "mine.jpg" };
    const task = new PictureOp("local", { said: { text: "like this one", images: [attached] } });
    const files = await shots(task, "file", 8, MONITOR, "view_image");
    await shots(task, "m", 12, MONITOR, "computer");
    expect(shows(await task.input(), "mine", ...files, "m0")).toEqual(["mine", ...files]);
  });
});

describe("when they go", () => {
  it.each(PROVIDER_IDS)("%s: every picture is sent once, however many one step took", async (provider) => {
    const task = new PictureOp(provider);
    await task.step({ tool: "browser", picture: "pageA", screen: page("a") }, { tool: "browser", picture: "pageB", screen: page("b") });
    expect(shows(await task.input(), "pageA", "pageB")).toEqual(["pageA", "pageB"]);
    const many = Array.from({ length: 14 }, (_, i) => `s${i}`);
    await task.step(...many.map((picture) => ({ tool: "screen_capture", picture, screen: MONITOR })));
    expect(shows(await task.input(), ...many)).toEqual(many);
    forceCompactNext(task.op.id);
    expect(shows(await task.input(), ...many)).toEqual(many);
  });

  it("a picture that is old already in the step that took it is sent once, then goes", async () => {
    const task = new PictureOp("openai");
    const many = Array.from({ length: 9 }, (_, i) => `s${i}`);
    await task.step(...many.map((picture) => ({ tool: "screen_capture", picture, screen: MONITOR })));
    expect(shows(await task.input(), ...many)).toEqual(many); // six of them old, none sent before
    await task.step({ tool: "computer", picture: "next", screen: MONITOR });
    expect(shows(await task.input(), ...many, "next")).toEqual(["s7", "s8", "next"]);
  });

  it("a drop is final: a picture of a page left for three others goes with its batch, though the task went back there", async () => {
    const task = new PictureOp("openai");
    await task.step({ tool: "browser", picture: "a0", screen: page("a") });
    const between = ["b", "c", "d"];
    for (const name of between) await task.step({ tool: "browser", picture: name, screen: page(name) });
    await task.step({ tool: "browser", picture: "a1", screen: page("a") }); // back on it, "a0" waits
    const rest = await shots(task, "m", 7, MONITOR, "computer"); // four more old ones, with "a0" and "b" six
    expect(shows(await task.input(), "a0", "a1", ...between, ...rest)).toEqual(["a1", "c", "d", "m4", "m5", "m6"]);
    await shots(task, "a", 3, page("a"));
    expect(shows(await task.input(), "b", ...rest.slice(0, 4))).toEqual([]);
  });

  it("what went stays gone after a turn that left no reply row", async () => {
    const task = new PictureOp("openai");
    const taken = await shots(task, "p", 9, MONITOR, "computer");
    expect(shows(await task.input(), ...taken)).toEqual(taken.slice(-3));
    for (let n = 0; n < 3; n++) {
      task.silentTurn(4_000);
      expect(shows(await task.input(), ...taken)).toEqual(taken.slice(-3));
    }
  });

  it("they never reach the number a provider takes in one request, even where they wait for a rewrite", async () => {
    const task = new PictureOp("anthropic");
    const taken = await shots(task, "p", 52, MONITOR, "computer");
    expect(shows(await task.input(), ...taken)).toEqual(taken);
    await task.step({ tool: "computer", picture: "last", screen: MONITOR }); // fifty old ones, half of the hundred
    expect(shows(await task.input(), ...taken, "last")).toEqual(["p50", "p51", "last"]);
  });

  describe("with a rewrite of the history", () => {
    const was = process.env.LAX_LLM_COMPACTION;
    beforeEach(() => { process.env.LAX_LLM_COMPACTION = "0"; });
    afterEach(() => { if (was === undefined) delete process.env.LAX_LLM_COMPACTION; else process.env.LAX_LLM_COMPACTION = was; });

    it("they go when the view is cut, and stay gone after it", async () => {
      const task = new PictureOp("anthropic");
      const taken = await shots(task, "p", 6, MONITOR, "computer");
      expect(shows(await task.input(), ...taken)).toEqual(taken);
      forceCompactNext(task.op.id);
      await task.input();
      const after = await task.input();
      expect(shows(after, ...taken)).toEqual(taken.slice(-3));
      await task.step({ tool: "computer", picture: "p6", screen: MONITOR });
      const next = await task.input();
      expect(shows(next, ...taken, "p6")).toEqual([...taken.slice(-3), "p6"]);
      expect(next.messages.slice(0, after.messages.length)).toEqual(after.messages);
    });

    it("they stay gone after a restart, and after a line of the harness's own is merged into the next", async () => {
      const task = new PictureOp("anthropic");
      const taken = await shots(task, "p", 6, MONITOR, "computer");
      task.silentTurn();
      forceCompactNext(task.op.id);
      await task.input();
      const after = await task.input();
      expect(shows(after, ...taken)).toEqual(taken.slice(-3));
      task.silentTurn();
      expect(shows(await task.input(), ...taken)).toEqual(taken.slice(-3));
      task.measured(after, 40_000);
      _resetScreenshotPins();
      expect(shows(await task.input(), ...taken)).toEqual(taken.slice(-3));
    });

    it("they go with a batch of old tool output, and no later step changes what that one sent", async () => {
      const task = new PictureOp("anthropic");
      let before: TurnInput | null = null;
      let batches = 0;
      for (let n = 0; n < 40; n++) {
        await task.step({ tool: "screen_capture", picture: `p${n}`, chars: 24_000, screen: MONITOR });
        const input = await task.input();
        const stubs = (i: TurnInput) => results(i).filter((m) => isElidedToolResult(extractToolResultText(m.content))).length;
        if (before && stubs(input) > stubs(before)) {
          batches++;
          expect(results(input).filter((m) => picturesOnRow(m) > 0), `step ${n}`).toHaveLength(3); // the stub leaves a screenshot that is still needed
        } else if (before) {
          expect(input.messages.slice(0, before.messages.length), `step ${n}`).toEqual(before.messages);
        }
        before = input;
      }
      expect(batches).toBeGreaterThan(0);
    });

    it("a batch of old tool output takes a screenshot's text, not the picture the model still works from", async () => {
      const task = new PictureOp("anthropic");
      await task.step({ tool: "screen_capture", picture: "design", chars: 3_000, screen: MONITOR });
      const row = async () => results(await task.input())[0].content;
      for (let n = 0; n < 40 && !isElidedToolResult(extractToolResultText(await row())); n++) await task.step({ tool: "screen_capture", chars: 24_000 });
      expect(isElidedToolResult(extractToolResultText(await row()))).toBe(true);
      expect(shows(await task.input(), "design")).toEqual(["design"]);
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

  it("and old ones go before a summary is made, where that leaves room for the steps after it", async () => {
    const task = new PictureOp("anthropic");
    await shots(task, "p", 18, MONITOR, "computer");
    for (let n = 0; n < 5; n++) await task.step({ tool: "screen_capture", chars: 24_000 }); // so that no prune batch pays
    const rows = stored(task);
    const model = MODEL_OF.anthropic;
    const { maxTokens } = status.getContextStatus([], model, undefined, "cli");
    // 1,000 tokens past "Compact at" with the eighteen pictures, 21,500 under it with three.
    const baseline = Math.floor((maxTokens * compactionTriggers(maxTokens).compactAt) / 100) + 1_000 - pictureTokens(rows) - totalTokens(toChatParams(rows));
    const screenshots = screenshotsLeftOut(rows, screenshotBatch(task.op), task.op.id);
    expect(screenshots.waiting.size).toBe(15);
    const out = await compactHistory(rows, model, null, task.op.id, baseline, false, "cli", screenshots);
    expect(out.rewritten).toBe(true);
    expect(out.compacted).toBe(false); // nothing summarized
    expect(out.messages).toBe(rows);
  });

  it("and near the line for a summary the history is not changed step after step to free one picture", async () => {
    const summaries = vi.spyOn(compaction, "summarizeOldMessages").mockResolvedValue("What happened so far.");
    const model = "claude-haiku-4-5";
    const task = new PictureOp("anthropic", { model });
    const { maxTokens } = status.getContextStatus([], model, undefined, "cli");
    const base = (maxTokens * compactionTriggers(maxTokens).compactAt) / 100 - 25_000;
    let sent = await task.input();
    let size = base;
    const changed: number[] = [];
    for (let n = 0; n < 70; n++) {
      await task.step({ tool: "computer", picture: `p${n}`, chars: 1_500, screen: MONITOR });
      task.measured(sent, Math.round(size));
      const next = await task.input();
      if (JSON.stringify(next.messages.slice(0, sent.messages.length)) !== JSON.stringify(sent.messages)) changed.push(n);
      sent = next;
      size = base + pictureTokens(sent.messages) + sent.messages.reduce((sum, m) => sum + (m.role === "tool_result" ? extractToolResultText(m.content).length : JSON.stringify(m.content).length), 0) / 3.5;
    }
    expect(changed.length).toBeGreaterThan(0);
    expect(summaries).toHaveBeenCalled();
    summaries.mockRestore();
    for (let i = 1; i < changed.length; i++) expect(changed[i] - changed[i - 1], `rewritten at ${changed.join(", ")}`).toBeGreaterThanOrEqual(5);
  });

  it("and a step's measured size counts for the next one, less the pictures gone since", async () => {
    const task = new PictureOp("local");
    const model = MODEL_OF.local;
    let sent = await task.input();
    for (let n = 0; n < 12; n++) {
      await task.step({ tool: "computer", picture: `p${n}`, screen: MONITOR });
      task.measured(sent, 30_000);
      const rows = stored(task);
      const usage = lastTurnUsage(task.op.id);
      expect(usage?.contextTokens).toBe(30_000);
      const sizes: number[] = [];
      const spy = vi.spyOn(status, "getContextStatus").mockImplementation((_rows, _model, anchor) => { sizes.push(anchor?.anchorTokens ?? -1); return status.contextStatusForTokens(30_000, model); });
      await compactHistory(rows, model, usage, task.op.id, 0, false, "cli", screenshotsLeftOut(rows, screenshotBatch(task.op), task.op.id));
      spy.mockRestore();
      // The step's own picture came after the measurement; at the ninth six old ones leave it.
      expect(sizes[0], `step ${n}`).toBe(30_000 + TOKENS_PER_PICTURE - (n === 8 ? 6 * TOKENS_PER_PICTURE : 0));
      sent = await task.input();
    }
  });
});
