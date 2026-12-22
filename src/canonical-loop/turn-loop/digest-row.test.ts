// The situational digest is a history row, written on the rounds that carry
// one (digest-row.ts), whichever provider the op runs on.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { opDir } from "../../ops/event-log.js";
import type { Op } from "../../ops/types.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";
import { appendOpMessage, readOpMessages } from "../store.js";
import { DIGEST_EVERY, digestRowId, writeDigestRow } from "./digest-row.js";

const digest = vi.hoisted(() => ({ text: "[SITUATIONAL CONTEXT] recent actions: remember" as string | null }));
vi.mock("./situational-awareness.js", () => ({ buildSituationalAwareness: async () => digest.text }));

let seq = 0;
const newOp = (provider: string, lane = "interactive") => ({
  id: `op_digest_row_${Date.now()}_${seq++}`, type: "chat_turn", task: "x", lane,
  contextPack: { routing: { preferredProvider: provider } },
} as unknown as Op);

const digestRows = (opId: string) => readOpMessages(opId).filter((r) => r.messageId.startsWith(`sa-${opId}-`));

function seed(opId: string) {
  appendOpMessage({ messageId: `um-${opId}-0-0`, opId, turnIdx: 0, seqInTurn: 0, role: "user", content: { text: "hi" }, createdAt: new Date().toISOString() });
}

describe("writeDigestRow", () => {
  it.each(PROVIDER_IDS)("%s: writes round 0's digest after the round's rows, as a harness row", async (provider) => {
    const op = newOp(provider);
    seed(op.id);
    await writeDigestRow(op, 0);
    const rows = readOpMessages(op.id);
    expect(rows.map((r) => r.messageId)).toEqual([`um-${op.id}-0-0`, digestRowId(op.id, 0)]);
    expect(rows[1]).toMatchObject({ role: "user", turnIdx: 0, seqInTurn: 1, content: { text: digest.text, kind: "digest" } });
  });

  it("writes a retried round's row once, then one every DIGEST_EVERY rounds", async () => {
    const op = newOp("local");
    seed(op.id);
    for (let turn = 0; turn <= 2 * DIGEST_EVERY; turn++) {
      await writeDigestRow(op, turn);
      await writeDigestRow(op, turn);
    }
    expect(digestRows(op.id).map((r) => r.turnIdx)).toEqual([0, DIGEST_EVERY, 2 * DIGEST_EVERY]);
  });

  it("waits for the first round with something to say", async () => {
    const op = newOp("local");
    seed(op.id);
    digest.text = null;
    await writeDigestRow(op, 0);
    digest.text = "[SITUATIONAL CONTEXT] recent actions: read";
    await writeDigestRow(op, 1);
    expect(digestRows(op.id).map((r) => r.turnIdx)).toEqual([1]);
  });

  it("a digest that cannot be saved costs the round nothing else, and the next round writes one", async () => {
    const op = newOp("anthropic");
    seed(op.id);
    const lock = join(opDir(op.id), "operation.lock");
    writeFileSync(lock, "foreign-live-holder", { flag: "wx" });
    await expect(writeDigestRow(op, 0)).resolves.toBeUndefined();
    expect(digestRows(op.id)).toEqual([]);
    rmSync(lock, { force: true });
    await writeDigestRow(op, 1);
    expect(digestRows(op.id).map((r) => r.turnIdx)).toEqual([1]);
  });

  it("covers the long autonomous lanes, which drift too, and leaves the build lane alone", async () => {
    for (const [lane, rows] of [["agent", 1], ["background", 1], ["build", 0]] as const) {
      const op = newOp("anthropic", lane);
      seed(op.id);
      await writeDigestRow(op, 0);
      expect(digestRows(op.id), lane).toHaveLength(rows);
    }
  });
});
