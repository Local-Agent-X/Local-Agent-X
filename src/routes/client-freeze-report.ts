/**
 * The server.log line for each UI-stall report the renderer's freeze probe
 * (public/js/perf-longtask.js) posts to /api/health/client-freeze.
 *
 * Kinds:
 *   - longtask / freeze: how long the chat page's main thread was blocked.
 *   - frame: a long animation frame, with the scripts that ran in it (file,
 *     function, char position, what invoked them) — the "by what" the first
 *     two never had.
 *   - input: a click or key the page took long to handle, and what it hit.
 *   - keymiss: a burst of typing that reached the page while no text field had
 *     focus, with where focus sat and what was pressed last ("I can click but
 *     can't type in the chat box"). Never which keys.
 *
 * Every string is page-supplied, so each is cut to a bound and stripped of
 * control characters before it reaches the log: one entry is one line.
 */

const REPORT_WINDOW_MS = 10 * 60 * 1000;
// A rolling window, not a lifetime total: a lifetime cap of 60 went silent on
// a long-running server, so the stall the user was reporting went unrecorded.
const REPORT_CAP_PER_WINDOW = 120;
const MAX_MS = 600_000;

let loggedAt: number[] = [];

function text(v: unknown, max: number): string {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, max) : "";
}

function ms(v: unknown): number {
  return Math.max(0, Math.min(Math.round(Number(v) || 0), MAX_MS));
}

function frameScripts(v: unknown): string {
  if (!Array.isArray(v)) return "";
  return v.slice(0, 3).map((s) => {
    const r = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
    const pos = Number(r.pos);
    const where = `${text(r.src, 160) || "?"}${Number.isInteger(pos) && pos >= 0 ? `:${pos}` : ""}`;
    const fn = text(r.fn, 80);
    const invoker = text(r.invoker, 80);
    const layout = ms(r.layoutMs);
    return ` | ${ms(r.ms)}ms ${fn ? `${fn} @ ` : ""}${where}${invoker ? ` by ${invoker}` : ""}${layout ? ` layout:${layout}ms` : ""}`;
  }).join("");
}

/** The log line for one reported entry, or null when it is noise or malformed. */
export function formatFreezeEntry(e: unknown): string | null {
  if (typeof e !== "object" || e === null) return null;
  const r = e as Record<string, unknown>;
  const total = ms(r.ms);
  const at = text(r.t, 32);
  const atPart = at ? ` at:${at}` : "";
  if (r.kind === "input") {
    const delay = ms(r.delayMs);
    if (delay < 200 && total < 200) return null;
    return `[client-freeze] input ${text(r.event, 24) || "?"} waited ${delay}ms (total ${total}ms) on:${text(r.target, 80) || "?"}${atPart}`;
  }
  if (r.kind === "keymiss") {
    const count = Math.min(Math.max(Math.round(Number(r.count) || 0), 0), 10_000);
    if (count < 3) return null;
    const pressed = text(r.pressed, 80);
    const ago = Number(r.pressedAgoMs);
    const agoPart = Number.isFinite(ago) && ago >= 0 ? ` ${ms(ago)}ms before` : "";
    return `[client-freeze] keymiss ${count} keys over ${total}ms went to:${text(r.focus, 100) || "?"}${pressed ? ` last-press:${pressed}${agoPart}` : ""}${atPart}`;
  }
  if (total < 200) return null;
  if (r.kind === "frame") {
    const scripts = frameScripts(r.scripts);
    return `[client-freeze] frame ${total}ms block:${ms(r.blockMs)}ms render:${ms(r.renderMs)}ms${atPart}${scripts || " | no script attributed (style/layout/GC)"}`;
  }
  const kind = r.kind === "longtask" ? "longtask" : "freeze";
  const where = text(r.where, 120);
  return `[client-freeze] ${kind} ${total}ms${where ? ` in:${where}` : ""}${atPart}`;
}

/** Log up to 10 entries of one report, within the rolling cap. */
export function logFreezeReport(entries: unknown[], now = Date.now()): number {
  loggedAt = loggedAt.filter((t) => t > now - REPORT_WINDOW_MS);
  let logged = 0;
  for (const e of entries.slice(0, 10)) {
    if (loggedAt.length >= REPORT_CAP_PER_WINDOW) break;
    const line = formatFreezeEntry(e);
    if (!line) continue;
    loggedAt.push(now);
    logged++;
    console.warn(line);
  }
  return logged;
}

/** Test seam: forget the rolling window. */
export function resetFreezeReportWindow(): void {
  loggedAt = [];
}
