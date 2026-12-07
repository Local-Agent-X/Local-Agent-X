/**
 * An Android screen as the judge reads it: uiautomator's view hierarchy
 * (src/android dumpUi) turned into a numbered list of the elements a person
 * sees or can touch, and a planner's selector resolved against that list.
 * Pure: android-driver.ts fetches the dump and taps what this resolves.
 */

export interface ScreenElement {
  /** 1-based number in the screen list: the planner's `#N`. */
  n: number;
  text: string;
  desc: string;
  /** The resource id without its package (`habit_name`, not `com.x:id/habit_name`). */
  id: string;
  /** The widget's class without its package (`Button`, `EditText`). */
  kind: string;
  clickable: boolean;
  editable: boolean;
  checked: boolean | null;
  enabled: boolean;
  /** Where to tap: the centre of its bounds. */
  x: number;
  y: number;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decode(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? "";
    return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
}

function attrsOf(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[m[1]] = decode(m[2]);
  return attrs;
}

interface RawNode { a: Record<string, string>; parent: number; text: string; desc: string; clickable: boolean; editable: boolean }

/** The dump's nodes in document order, each knowing its parent. */
function rawNodes(xml: string): RawNode[] {
  const nodes: RawNode[] = [];
  const open: number[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)(\/?)>|<\/node>/g)) {
    if (m[0] === "</node>") { open.pop(); continue; }
    const a = attrsOf(m[1]);
    nodes.push({
      a, parent: open.length ? open[open.length - 1] : -1,
      text: (a.text ?? "").trim(), desc: (a["content-desc"] ?? "").trim(),
      clickable: a.clickable === "true" || a["long-clickable"] === "true",
      editable: /EditText|TextField/i.test(a.class ?? ""),
    });
    if (m[2] !== "/") open.push(nodes.length - 1);
  }
  return nodes;
}

/**
 * The elements of a uiautomator dump worth naming: anything with text or a
 * description, and anything that can be tapped or typed in. Layout containers
 * with neither are left out, so the list reads like the screen.
 *
 * A Compose button is a clickable node with no label of its own and its words
 * in a child: habit-tracker-android's first screen read as an unlabelled
 * "button (View)" beside a separate "Add habit" text (2026-12-07). The words
 * are folded into the button, as TalkBack reads it, so the planner sees one
 * "Add habit" button.
 */
export function parseScreen(xml: string): ScreenElement[] {
  const nodes = rawNodes(xml);
  const folded = new Set<number>();
  /** Buttons whose label is made of their children's words (none of their own). */
  const labelledByChildren = new Set<number>();
  nodes.forEach((node, i) => {
    if (node.clickable || node.editable || (!node.text && !node.desc)) return;
    let up = node.parent;
    while (up >= 0 && !nodes[up].clickable) up = nodes[up].parent;
    if (up < 0) return;
    const button = nodes[up];
    // A text field's label sits inside it ("Habit name"): it names the field, and is not what it holds.
    if (button.editable) {
      if (!button.desc) { button.desc = node.text || node.desc; folded.add(i); }
      return;
    }
    const unlabelled = !button.text && !button.desc;
    if (!(unlabelled || labelledByChildren.has(up))) return;
    button.text = [button.text, node.text || node.desc].filter(Boolean).join(" ");
    labelledByChildren.add(up);
    folded.add(i);
  });
  const out: ScreenElement[] = [];
  nodes.forEach((node, i) => {
    if (folded.has(i)) return;
    const { a, text, desc, clickable, editable } = node;
    const b = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(a.bounds ?? "");
    if (!b) return;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) return; // off screen or collapsed: nobody sees it
    if (!text && !desc && !clickable && !editable && a.checkable !== "true") return;
    out.push({
      n: out.length + 1, text, desc, clickable, editable,
      kind: (a.class ?? "").split(".").pop() ?? "",
      id: (a["resource-id"] ?? "").replace(/^.*:id\//, ""),
      checked: a.checkable === "true" ? a.checked === "true" : null,
      enabled: a.enabled !== "false",
      x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2),
    });
  });
  return out;
}

/** One line per element, as the planner and the judge read the screen. */
export function describeElement(e: ScreenElement): string {
  const role = e.editable ? "field" : e.checked !== null ? "toggle" : e.clickable ? "button" : "text";
  const label = [e.text && `"${e.text.slice(0, 80)}"`, e.desc && `desc "${e.desc.slice(0, 80)}"`, e.id && `id ${e.id}`].filter(Boolean).join(" ");
  const state = [e.checked === true && "on", e.checked === false && "off", !e.enabled && "disabled", e.editable && !e.text && "empty"].filter(Boolean).join(", ");
  return `#${e.n} ${role} ${label || `(${e.kind || "unlabelled"})`}${state ? ` [${state}]` : ""}`;
}

/** The screen's words in reading order, one element per line: what an action
 *  made appear is read off this, and the judge's page_after is made of it. */
export function screenText(elements: readonly ScreenElement[]): string {
  return elements.map((e) => [e.text, e.desc].filter(Boolean).join(" ")).filter(Boolean).join("\n");
}

/** The most elements a snapshot lists: a long list is scrolled, not read whole. */
const MAX_LISTED = 80;

export function screenSnapshot(elements: readonly ScreenElement[], where: string): string {
  const listed = elements.slice(0, MAX_LISTED).map(describeElement);
  if (elements.length > MAX_LISTED) listed.push(`(${elements.length - MAX_LISTED} more below the list: scroll to reach them)`);
  return [`app: ${where}`, `screen elements (${elements.length}):`, ...(listed.length ? listed : ["(nothing on screen)"])].join("\n");
}

/**
 * The elements a selector names: `#N`, `text=…`, `desc=…`, `id=…`, or bare
 * text. Text matches exactly first, then as a case-blind part, so "Save"
 * names the Save button and not "Saved habits" when both are on screen.
 */
export function findElements(elements: readonly ScreenElement[], selector: string): ScreenElement[] {
  const s = selector.trim();
  const numbered = /^#(\d+)$/.exec(s);
  if (numbered) return elements.filter((e) => e.n === Number(numbered[1]));
  const m = /^(text|desc|id)\s*=\s*(.+)$/is.exec(s);
  const field = (m?.[1].toLowerCase() ?? "any") as "text" | "desc" | "id" | "any";
  const wanted = (m ? m[2] : s).trim().replace(/^(["'])(.*)\1$/s, "$2");
  const valuesOf = (e: ScreenElement) => field === "any" ? [e.text, e.desc, e.id] : [e[field]];
  const exact = elements.filter((e) => valuesOf(e).some((v) => v && v.toLowerCase() === wanted.toLowerCase()));
  if (exact.length > 0 || field === "id") return exact;
  return elements.filter((e) => valuesOf(e).some((v) => v && v.toLowerCase().includes(wanted.toLowerCase())));
}
