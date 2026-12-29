/**
 * The edits a user made to a mockup by hand, as the agent is told about them.
 *
 * The page reports them (public/js/mockup-page-log.js) and the page is not
 * trusted: any value may be missing, enormous, or written to read as an
 * instruction. So each edit is read field by field into a known shape, every
 * word from the page becomes one bounded plain line, and the whole list goes
 * inside wrapExternalContent. The user's notes are theirs: the shell holds the
 * words, never the page, and they stand outside the wrapper, tied to the list
 * by number.
 */
import { wrapExternalContent } from "../sanitize.js";
import { handCopySourceWords, type HandCopySource } from "./hand-copy.js";

type Box = { x: number; y: number; w: number; h: number };
type Place = { parent: string; index: number; of: number };

interface EditOf { selector: string; now: string; words: string; width: number }
export type MockupEdit = EditOf & (
  | { kind: "move"; by: "order"; before: Place; after: Place }
  | { kind: "move"; by: "offset"; before: Box; after: Box; styles: string }
  | { kind: "resize"; before: Box; after: Box; styles: string }
  | { kind: "text"; before: string; after: string }
  | { kind: "delete"; before: Box }
  | { kind: "note"; note: number }
);

export interface MockupView { name: "phone" | "tablet" | "desktop" | "custom"; width: number; height: number }

export interface MockupEditReport {
  app: string;
  /** The saved page, as the agent's file tools name it. */
  path: string;
  view: MockupView;
  edits: MockupEdit[];
  /** The user's notes by the id each has in `edits`. */
  notes: Map<number, string>;
  /** What the page is a copy of, when it is a hand copy and not a mockup the agent wrote. */
  copyOf?: HandCopySource | null;
}

const EDITS_READ_MAX = 2000;
const WORDS_MAX = 80;
const TEXT_MAX = 400;
const NOTE_MAX = 1000;
const NOTES_MAX = 40;
/** A cut selector names another element, so a longer one is not given at all. */
const SELECTOR_MAX = 600;
const STYLE_NAMES = new Set(["position", "left", "top", "right", "bottom", "width", "height", "display", "flex", "max-width", "max-height"]);
export const EDIT_LIST_CHARS_MAX = 12_000;

const UNPAIRED = /\p{Cs}/gu;
// As the element picker's (public/js/apps-ide-picker.js): a selector keeps a
// zero-width joiner standing between two characters, or it names nothing.
const SELECTOR_INVISIBLE = /(?!(?<=[^\s\p{Cc}\p{Cf}`])[\u200C\u200D][^\s\p{Cc}\p{Cf}`])\p{Cf}/gu;

function plain(value: unknown, max: number, invisible: RegExp = /\p{Cf}/gu): string {
  if (typeof value !== "string") return "";
  const line = value.slice(0, max * 4).replace(UNPAIRED, "").replace(invisible, "").replace(/[\s\p{Cc}`]+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max).replace(UNPAIRED, "")}…` : line;
}

function selector(value: unknown): string {
  return typeof value === "string" && value.length <= SELECTOR_MAX ? plain(value, SELECTOR_MAX, SELECTOR_INVISIBLE) : "";
}

const fieldsOf = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});
const whole = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.max(-99_999, Math.min(99_999, Math.round(value))) : 0);

function box(value: unknown): Box {
  const f = fieldsOf(value);
  return { x: whole(f.x), y: whole(f.y), w: whole(f.w), h: whole(f.h) };
}

function place(value: unknown): Place {
  const f = fieldsOf(value);
  return { parent: selector(f.parent), index: whole(f.index), of: whole(f.of) };
}

function styles(value: unknown): string {
  return Object.entries(fieldsOf(value))
    .filter(([name, v]) => STYLE_NAMES.has(name) && typeof v === "string")
    .map(([name, v]) => `${name}: ${plain(v, 40)}`).join("; ");
}

function readEdit(value: unknown): MockupEdit | null {
  const f = fieldsOf(value);
  const about = { selector: selector(f.selector), now: selector(f.now), words: plain(f.words, WORDS_MAX), width: whole(f.width) };
  switch (f.kind) {
    case "move":
      return f.by === "order"
        ? { ...about, kind: "move", by: "order", before: place(f.before), after: place(f.after) }
        : { ...about, kind: "move", by: "offset", before: box(f.before), after: box(f.after), styles: styles(f.styles) };
    case "resize": return { ...about, kind: "resize", before: box(f.before), after: box(f.after), styles: styles(f.styles) };
    case "text": return { ...about, kind: "text", before: plain(f.before, TEXT_MAX), after: plain(f.after, TEXT_MAX) };
    case "delete": return { ...about, kind: "delete", before: box(f.before) };
    case "note": return { ...about, kind: "note", note: whole(f.note) };
    default: return null;
  }
}

/** The page's report as edits; whatever is not one is dropped. */
export function readMockupEdits(raw: unknown): MockupEdit[] {
  return Array.isArray(raw) ? raw.slice(0, EDITS_READ_MAX).map(readEdit).filter((e) => e !== null) : [];
}

/** The shell's `{ id: words }` as notes, empty ones left out. */
export function readMockupNotes(raw: unknown): Map<number, string> {
  const notes = new Map<number, string>();
  for (const [id, words] of Object.entries(fieldsOf(raw)).slice(0, NOTES_MAX)) {
    const text = plain(words, NOTE_MAX);
    if (Number(id) > 0 && text) notes.set(Number(id), text);
  }
  return notes;
}

export function readMockupView(raw: unknown): MockupView {
  const f = fieldsOf(raw);
  const name = (["phone", "tablet", "desktop", "custom"] as const).find((n) => n === f.name) ?? "custom";
  return { name, width: whole(f.width), height: whole(f.height) };
}

const named = (sel: string) => (sel ? `\`${sel}\`` : "(an element whose selector is too long to give)");
const size = (b: Box) => `${b.w}x${b.h}px`;

function editLine(e: MockupEdit, noteNumber: number): string {
  const words = e.words && e.kind !== "text" ? ` ("${e.words}")` : "";
  const where = `${named(e.selector)}${words}`;
  const tail = `${e.now ? `; in the saved page it is ${named(e.now)}` : ""} [${e.width}px wide]`;
  const wrote = "styles" in e && e.styles ? `; wrote ${e.styles}` : "";
  switch (e.kind) {
    case "move":
      return e.by === "order"
        ? `moved ${where}: place ${e.before.index} of ${e.before.of} in ${named(e.before.parent)} → place ${e.after.index} of ${e.after.of} in ${named(e.after.parent)}${tail}`
        : `shifted ${where}: x ${e.before.x}, y ${e.before.y} → x ${e.after.x}, y ${e.after.y}${wrote}${tail}`;
    case "resize": return `resized ${where}: ${size(e.before)} → ${size(e.after)}${wrote}${tail}`;
    case "text": return `retyped ${where}: "${e.before}" → "${e.after}"${tail}`;
    case "delete": return `deleted ${where}: was ${size(e.before)} [${e.width}px wide]`;
    case "note": return `note ${noteNumber} is about ${where}${tail}`;
  }
}

/** The edit list, cut at whole lines once it holds EDIT_LIST_CHARS_MAX. */
function editList(lines: string[]): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > EDIT_LIST_CHARS_MAX) break;
    used += line.length + 1;
    kept.push(line);
  }
  const left = lines.length - kept.length;
  return kept.join("\n") + (left > 0 ? `\n(The list was cut here: ${left} more ${left === 1 ? "edit is" : "edits are"} not listed. The saved page holds all of them.)` : "");
}

/** The opening of the message for a copy of something that already exists: the
 *  edits are wanted in the real source, and the saved copy is only how it should look. */
function copyLead(source: HandCopySource, path: string, seen: string, changes: number): string[] {
  return [
    "(Page edited by hand in the preview: the app wrote this from what the user did there, not typed by the user except the notes.)",
    `I edited a copy of ${handCopySourceWords(source)} by hand and pressed Save and send: ${seen}. ` +
      (changes === 0 ? "I changed nothing in it. " : "Make these edits in its real source, and leave the rest of it as it is. ") +
      `The copy is saved at ${path} with my edits in it: that page frozen as it looked, to read for what I want. It is not a file to build from or to put in the app.`,
  ];
}

/**
 * The message the chat receives when the user presses Save and send. Its first
 * line marks it as written by the app (chat-ws/app-message-text.ts), so memory
 * and routing do not take the page's words for the user's.
 */
export function mockupEditsMessage(report: MockupEditReport): string {
  const { edits, view } = report;
  // Notes are numbered in the order they appear, whatever ids they had.
  const pinned = edits.filter((e) => e.kind === "note" && report.notes.has(e.note));
  const numberOf = (e: MockupEdit) => pinned.indexOf(e) + 1;
  const changes = edits.filter((e) => e.kind !== "note");
  const lines = edits.filter((e) => e.kind !== "note" || pinned.includes(e)).map((e, i) => `${i + 1}. ${editLine(e, numberOf(e))}`);
  const notes = pinned.map((e, i) => `${i + 1}. ${e.kind === "note" ? report.notes.get(e.note) : ""}`);
  const count = changes.length === 0 ? "no edits" : `${changes.length} ${changes.length === 1 ? "edit" : "edits"}`;
  const seen = `${count}, last seen at ${view.name} size, ${view.width}x${view.height}px`;
  const lead = report.copyOf ? copyLead(report.copyOf, report.path, seen, changes.length) : [
    "(Mockup edited by hand in the preview: the app wrote this from what the user did there, not typed by the user except the notes.)",
    `I edited the mockup "${report.app}" and pressed Save and send: ${seen}. ` +
      `The page is saved at ${report.path} with my edits in it; the version from before is kept as a snapshot. ${changes.length === 0 ? "I left the layout as you wrote it" : "Build from the saved page and keep what I changed"}.`,
  ];
  const selectors = report.copyOf
    ? "A selector names its element in the copy as it stood at that edit, and the copy is the page as its own code drew it: find what draws that element in the source."
    : "A selector names its element as the page stood at that edit; its name in the saved page is given where that differs.";
  return [
    ...lead,
    ...(notes.length > 0 ? [`My notes:\n${notes.join("\n")}`] : []),
    ...(lines.length > 0 ? [`What changed, read from the page, in order. ${selectors}\n${wrapExternalContent(editList(lines), "mockup page")}`] : []),
  ].join("\n\n");
}
