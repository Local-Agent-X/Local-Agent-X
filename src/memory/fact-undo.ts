/**
 * Undo one memory change from the change log (fact-events.ts). Each undo is
 * itself a change, logged as the actor that asked for it, so an undo can be
 * undone too.
 *
 * - end: the fact is current again. What replaced it stays current; the result
 *   names it so the user can decide about it.
 * - delete: the row comes back as it was, with its keyword and topic links.
 * - change: the changed fields go back to what they were.
 * - create: the fact is ended (not deleted), and every fact that ended in its
 *   favour is current again.
 * - reopen: the fact is ended again.
 *
 * An undone end stays undone: no sweep ends the fact again for what was already
 * saved (fact-events.ts endUndone). That is known on this machine only, since the log
 * does not sync.
 */
import type Database from "better-sqlite3";
import { relinkFact } from "./fact-links.js";
import { getFactEvent, withFactActor, type FactEvent } from "./fact-events.js";

type Db = InstanceType<typeof Database>;

export interface UndoResult {
  ok: boolean;
  message: string;
  factId?: number;
  /** Topics whose pages show this fact, to rebuild after the undo. */
  entities: string[];
}

const fail = (message: string): UndoResult => ({ ok: false, message, entities: [] });

function entitiesOf(row: Record<string, unknown> | null): string[] {
  try { return row ? JSON.parse(String(row.entities ?? "[]")) as string[] : []; } catch { return []; }
}

/** An undo that cannot make the fact searchable again fails as a whole. */
function relink(db: Db, hasFts: boolean, id: number, content: string, entities: string[]): void {
  const { indexError } = relinkFact(db, hasFts, id, content, entities);
  if (indexError) throw new Error(indexError);
}

function end(db: Db, id: number, reason: string): boolean {
  const now = Date.now();
  return db.prepare("UPDATE facts SET valid_to = ?, invalidated_by = NULL, invalidation_reason = ?, last_updated = MAX(?, last_updated + 1) WHERE id = ? AND valid_to IS NULL")
    .run(now, reason, now, id).changes > 0;
}

function reopen(db: Db, ev: FactEvent): UndoResult {
  const current = db.prepare("SELECT valid_to, invalidated_by, content FROM facts WHERE id = ?").get(ev.factId) as
    { valid_to: number | null; invalidated_by: number | null; content: string } | undefined;
  if (!current) return fail(`memory #${ev.factId} no longer exists`);
  if (current.valid_to == null) return fail(`memory #${ev.factId} is already current`);
  try {
    db.prepare("UPDATE facts SET valid_to = NULL, invalidated_by = NULL, invalidation_reason = NULL, last_updated = MAX(?, last_updated + 1) WHERE id = ?")
      .run(Date.now(), ev.factId);
  } catch (e) {
    if ((e as Error).message.includes("UNIQUE")) return fail(`an identical memory is already current, so #${ev.factId} was left as it is`);
    throw e;
  }
  const by = current.invalidated_by != null
    ? db.prepare("SELECT id, content, valid_to FROM facts WHERE id = ?").get(current.invalidated_by) as { id: number; content: string; valid_to: number | null } | undefined
    : undefined;
  const replaced = by && by.valid_to == null ? ` Memory #${by.id} ("${by.content.slice(0, 120)}"), which had replaced it, is still current too.` : "";
  return { ok: true, factId: ev.factId, message: `Memory #${ev.factId} is current again: "${current.content.slice(0, 160)}".${replaced}`, entities: entitiesOf(ev.before) };
}

/** Mark a change undone by the latest change of its fact, the one the undo just made. */
function markUndone(db: Db, eventId: number, factId: number): void {
  db.prepare("UPDATE fact_events SET undone_by = (SELECT MAX(id) FROM fact_events WHERE fact_id = ?) WHERE id = ?").run(factId, eventId);
}

/** The facts that ended in favour of `id`, current again. The newest of several copies
 *  comes back; an older one that says the same stays history. */
function reopenEndedFor(db: Db, id: number): UndoResult[] {
  const ended = db.prepare("SELECT id FROM facts WHERE invalidated_by = ? AND valid_to IS NOT NULL ORDER BY id DESC").all(id) as Array<{ id: number }>;
  return ended.flatMap(({ id: factId }) => {
    const last = db.prepare("SELECT MAX(id) AS id FROM fact_events WHERE fact_id = ? AND op = 'end'").get(factId) as { id: number | null };
    const ev = last.id === null ? null : getFactEvent(db, last.id);
    const result = ev ? reopen(db, ev) : fail(`no record of how memory #${factId} ended`);
    if (ev && result.ok) markUndone(db, ev.id, factId);
    return result.ok ? [result] : [];
  });
}

function undoCreate(db: Db, ev: FactEvent): UndoResult {
  if (!end(db, ev.factId, `undid change #${ev.id} (${ev.op})`)) return fail(`memory #${ev.factId} is not current`);
  const back = ev.op === "create" ? reopenEndedFor(db, ev.factId) : [];
  return {
    ok: true, factId: ev.factId,
    message: [`Memory #${ev.factId} is no longer current (kept as history).`, ...back.map((r) => r.message)].join(" "),
    entities: [...new Set([...entitiesOf(ev.after), ...back.flatMap((r) => r.entities)])],
  };
}

function restoreDeleted(db: Db, hasFts: boolean, ev: FactEvent): UndoResult {
  if (!ev.before) return fail(`memory #${ev.factId} was erased at your request; there is nothing to restore`);
  if (db.prepare("SELECT 1 FROM facts WHERE id = ?").get(ev.factId)) return fail(`memory #${ev.factId} already exists`);
  const columns = (db.prepare("PRAGMA table_info(facts)").all() as Array<{ name: string }>).map((c) => c.name).filter((c) => c in ev.before!);
  try {
    db.prepare(`INSERT INTO facts (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => ev.before![c] as never));
  } catch (e) {
    if ((e as Error).message.includes("UNIQUE")) return fail(`an identical memory is already current, so #${ev.factId} was not brought back`);
    throw e;
  }
  const entities = entitiesOf(ev.before);
  relink(db, hasFts, ev.factId, String(ev.before.content), entities);
  return { ok: true, factId: ev.factId, message: `Memory #${ev.factId} is back: "${String(ev.before.content).slice(0, 160)}".`, entities };
}

function revertChange(db: Db, hasFts: boolean, ev: FactEvent): UndoResult {
  if (!ev.before || !ev.after) return fail(`change #${ev.id} has no record of what it changed`);
  const fields = Object.keys(ev.before).filter((k) => k !== "id" && JSON.stringify(ev.before![k]) !== JSON.stringify(ev.after![k]));
  if (fields.length === 0) return fail(`change #${ev.id} changed nothing`);
  if (!db.prepare("SELECT 1 FROM facts WHERE id = ?").get(ev.factId)) return fail(`memory #${ev.factId} no longer exists`);
  db.prepare(`UPDATE facts SET ${fields.map((f) => `${f} = ?`).join(", ")} WHERE id = ?`).run(...fields.map((f) => ev.before![f] as never), ev.factId);
  const entities = [...new Set([...entitiesOf(ev.before), ...entitiesOf(ev.after)])];
  relink(db, hasFts, ev.factId, String(ev.before.content), entitiesOf(ev.before));
  return { ok: true, factId: ev.factId, message: `Memory #${ev.factId} is back to: "${String(ev.before.content).slice(0, 160)}".`, entities };
}

export function undoFactEvent(db: Db, hasFts: boolean, eventId: number, actor: string): UndoResult {
  const ev = getFactEvent(db, eventId);
  if (!ev) return fail(`no memory change #${eventId}`);
  if (ev.undoneBy != null) return fail(`change #${eventId} was already undone`);
  return withFactActor(db, actor, () => {
    let result: UndoResult;
    if (ev.op === "end") result = reopen(db, ev);
    else if (ev.op === "delete") result = restoreDeleted(db, hasFts, ev);
    else if (ev.op === "change") result = revertChange(db, hasFts, ev);
    else result = undoCreate(db, ev);
    if (result.ok) markUndone(db, ev.id, ev.factId);
    return result;
  });
}
