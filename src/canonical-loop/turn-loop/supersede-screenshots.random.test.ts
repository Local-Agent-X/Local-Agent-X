/**
 * Long tasks in random order, on every provider: several screens and pages,
 * parallel calls, files opened, large output, turns with no reply row, prune
 * batches and restarts. What the model needs is worked out here a second time,
 * from the pictures taken, and each request is read for it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setAriRequired } from "../../ari-kernel/state.js";
import { toolRoundPruneAtPercent } from "../../context-manager/compaction-policy.js";
import { getContextStatus } from "../../context-manager/status.js";
import { isElidedToolResult } from "../../harness-text.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { ScreenShown } from "../../types.js";
import type { TurnInput } from "../adapter-contract.js";
import { extractToolResultText } from "./content-extract.js";
import { _resetPrunedBoundaries } from "./prune-tool-rounds.js";
import { allowComputerControl, bytesOf, MODEL_OF, PictureOp, type PictureCall } from "./screenshot-op.test-helper.js";
import { _resetScreenshotPins } from "./supersede-screenshots.js";

const STEPS = 110;
const CLAUDE: readonly ProviderId[] = ["anthropic", "anthropic-api"];
/** Output a step may return, in characters: enough of them make a prune batch pay. */
const OUTPUT = 32_000;

interface Taken { name: string; step: number; screen: string; page: boolean; part: boolean }

const SCREENS: { tool: string; screen: ScreenShown }[] = [
  ...[0, 1, 2, 3, 4].map((n) => ({ tool: "browser", screen: { id: `tab 1 page ${n}`, page: true as const, path: `C:/uploads/${n}.png` } })),
  { tool: "screen_capture", screen: { id: "monitor 0" } },
  { tool: "computer", screen: { id: "monitor 0" } },
  { tool: "computer", screen: { id: "monitor 0", part: true } },
  { tool: "computer", screen: { id: "monitor 1" } },
  { tool: "android", screen: { id: "android 1" } },
];

/** What the next request must carry: what the last step took, the three newest
 *  whole pictures of each screen, and of pages only the three newest. */
function needed(taken: Taken[], step: number): string[] {
  const pages: string[] = [];
  for (const t of [...taken].reverse()) if (t.page && !pages.includes(t.screen)) pages.push(t.screen);
  return taken.filter((t, i) => {
    if (t.step === step) return true;
    const newer = taken.slice(i + 1).filter((o) => o.screen === t.screen && !o.part).length;
    // A page left for three others and come back to starts over: its earlier pictures may have gone.
    const since = new Set(taken.slice(i + 1).filter((o) => o.page && o.screen !== t.screen).map((o) => o.screen));
    return newer < 3 && (!t.page || (pages.indexOf(t.screen) < 3 && since.size < 3));
  }).map((t) => t.name);
}

const stubs = (input: TurnInput) => input.messages.filter((m) => m.role === "tool_result" && isElidedToolResult(extractToolResultText(m.content).split("\n")[0])).length;

beforeAll(async () => { setAriRequired(false); await allowComputerControl(); });
afterAll(() => setAriRequired(true));
beforeEach(() => { _resetScreenshotPins(); _resetPrunedBoundaries(); });

describe("a long task in random order", () => {
  it.each(PROVIDER_IDS.map((p, i) => [p, i + 1] as const))("%s, order %i: nothing needed is lost, what went stays gone, and requests repeat", async (provider, seed) => {
    let state = seed * 7919;
    const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const task = new PictureOp(provider);
    // Each step is measured past the prune's line and short of the summary's.
    const { maxTokens } = getContextStatus([], MODEL_OF[provider], undefined, "cli");
    const measured = Math.floor((maxTokens * (toolRoundPruneAtPercent(maxTokens) + 3)) / 100);
    const taken: Taken[] = [];
    const gone = new Set<string>();
    const seen = { batches: 0, prunes: 0, restarts: 0, rewritten: 0 };
    let before: TurnInput | null = null;
    for (let step = 0; step < STEPS; step++) {
      const at = `${provider} step ${step}`;
      if (step > 0 && random() < 0.1) task.silentTurn();
      else {
        const calls: PictureCall[] = Array.from({ length: random() < 0.25 ? 3 : 1 }, (_, i) => {
          const name = `s${step}n${i}`;
          const kind = random();
          if (kind < 0.12) return { tool: "view_image", picture: `file ${name}` };
          if (kind < 0.35) return { tool: "screen_capture", chars: Math.floor(random() * OUTPUT) };
          const { tool, screen } = SCREENS[Math.floor(random() * SCREENS.length)];
          taken.push({ name, step, screen: screen.id, page: screen.page === true, part: screen.part === true });
          return { tool, screen, picture: name, ...(random() < 0.3 ? { chars: 2_000 } : {}) };
        });
        await task.step(...calls);
      }
      const restarted = random() < 0.04;
      if (restarted) { _resetScreenshotPins(); _resetPrunedBoundaries(); seen.restarts++; }
      const input = await task.input();
      const sent = JSON.stringify(input.messages);
      const shown = new Set(taken.filter((t) => sent.includes(bytesOf(t.name))).map((t) => t.name));
      expect(needed(taken, step).filter((name) => !shown.has(name)), `${at}: needed and lost`).toEqual([]);
      expect([...gone].filter((name) => shown.has(name)), `${at}: came back`).toEqual([]);
      const went = taken.filter((t) => !shown.has(t.name) && !gone.has(t.name)).map((t) => t.name);
      went.forEach((name) => gone.add(name));
      const pruned = before !== null && stubs(input) > stubs(before);
      if (pruned) seen.prunes++;
      if (went.length > 0) {
        seen.batches++;
        // Without a rewrite the others give up at least six together, and Claude
        // none before half the pictures it takes in one request.
        if (!pruned) expect(went.length, at).toBeGreaterThanOrEqual(CLAUDE.includes(provider) ? 50 : 6);
      }
      if (before && !restarted && !pruned && went.length === 0) {
        // The last row can be a line of the harness's own the next is merged into.
        const settled = before.messages.at(-1)?.role === "user" ? before.messages.slice(0, -1) : before.messages;
        expect(input.messages.slice(0, settled.length), `${at}: changed with no reason`).toEqual(settled);
      } else seen.rewritten++;
      if (step > 0) task.measured(input, measured);
      before = input;
    }
    expect(seen.batches, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.prunes, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.restarts, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.rewritten, JSON.stringify(seen)).toBeLessThan(STEPS / 3);
  }, 120_000);
});
