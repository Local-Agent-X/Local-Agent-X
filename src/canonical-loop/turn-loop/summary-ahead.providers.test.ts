// Every provider's next summary is written ahead, and each is listed with when
// it may be: beside a running turn, or only between turns. A new provider fails
// here until someone decides which (AGENTS.md: a model-path change lands for
// every provider).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("./compact-history.js", async (original) => {
  const actual = await original<typeof import("./compact-history.js")>();
  return { ...actual, compactHistory: vi.fn(actual.compactHistory) };
});

import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { Op } from "../../ops/types.js";
import { opDir } from "../../ops/event-log.js";
import { appendOpMessage } from "../store.js";
import { buildTurnInput } from "./build-input.js";
import { compactHistory } from "./compact-history.js";
import { reloadSettings, saveSettings } from "../../settings.js";
import { compactionTriggers, prepareSummaryAtTokens } from "../../context-manager/compaction-policy.js";
import { SUMMARY_AHEAD, writesAheadMidTask } from "../../context-manager/prepared-summary.js";

const EXPECTED: Record<ProviderId, "mid-task" | "idle-only"> = {
  anthropic: "mid-task",
  "anthropic-api": "mid-task",
  codex: "mid-task",
  openai: "mid-task",
  xai: "mid-task",
  gemini: "mid-task",
  "ollama-cloud": "mid-task",
  // One request at a time.
  local: "idle-only",
  // Unknown concurrency.
  custom: "idle-only",
};

let dir: string;
let prevEnv: string | undefined;
beforeEach(() => {
  prevEnv = process.env.LAX_DATA_DIR;
  dir = mkdtempSync(join(tmpdir(), "lax-summary-ahead-"));
  process.env.LAX_DATA_DIR = dir;
  reloadSettings();
});
afterEach(() => {
  if (prevEnv === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevEnv;
  rmSync(dir, { recursive: true, force: true });
  reloadSettings();
});

describe("when each provider's summary is written ahead", () => {
  it("lists every provider", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...PROVIDER_IDS].sort());
    expect(SUMMARY_AHEAD).toEqual(EXPECTED);
  });

  it.each(PROVIDER_IDS)("%s: the turn loop is told so", async (provider) => {
    const opId = `op_ahead_${process.pid}_${provider}`;
    appendOpMessage({ messageId: "u-0", opId, turnIdx: 0, seqInTurn: 0, role: "user", content: { text: "hi" }, createdAt: "2026-12-30T07:00:00.000Z" });
    const op = { id: opId, type: "chat_turn", model: "some-model", task: "hi", lane: "interactive", contextPack: { routing: { preferredProvider: provider } } } as unknown as Op;
    vi.mocked(compactHistory).mockClear();
    try {
      await buildTurnInput(op, 1, null);
    } finally {
      rmSync(opDir(opId), { recursive: true, force: true });
    }
    expect(vi.mocked(compactHistory).mock.calls[0][8]).toBe(EXPECTED[provider] === "mid-task");
  });

  it("a provider nobody named is treated as one request at a time", () => {
    for (const unknown of [null, undefined, "", "someone-new"]) expect(writesAheadMidTask(unknown)).toBe(false);
  });
});

describe("the size a summary is started at", () => {
  it("is 340K and 255K under the 400K and 300K lines of a 1M window", () => {
    expect(prepareSummaryAtTokens(1_000_000)).toEqual({ midTask: 340_000, betweenMessages: 255_000 });
  });

  it("sits under each line at every window size and setting, and moves neither", () => {
    for (const compactAtTokens of [0, 300_000, 400_000]) {
      saveSettings({ compactAtTokens });
      for (const window of [8_192, 32_768, 200_000, 949_000, 1_000_000]) {
        const { warningAt, compactAt } = compactionTriggers(window);
        const at = prepareSummaryAtTokens(window);
        expect(at.midTask).toBe(Math.floor((window * compactAt * 0.85) / 100));
        expect(at.betweenMessages).toBe(Math.floor((window * warningAt * 0.85) / 100));
        expect(at.midTask).toBeLessThan((window * compactAt) / 100);
      }
    }
  });
});
