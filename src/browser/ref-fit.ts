/**
 * Which control on the page is the one a ref was given for. An action by ref is
 * for that control or for none: a link's ref must not press the "Delete: {the
 * same title}" beside it because the words are in both.
 *
 * Names are made as the snapshot made them (extract-name.ts), cuts included, and
 * must be equal. Controls that are called the same are told apart by what the
 * snapshot recorded: their identifiers, their address, then the place they were
 * drawn at. When that does not tell them apart, none of them is the answer.
 *
 * The agent was shown the control under its name, so a control of a similar name is
 * not it: with "Save" gone, "Save as draft" is not pressed for it. What the page
 * itself writes beside a name is no other name: a counter, a mark for unread mail,
 * and "Saving" for "Save" (`stillCalled`). When none in its frame is called what it
 * was, one that still is but for that is known by its identifier or its address,
 * unless its name is now that of another control of the same list: then the list
 * has moved. Last, a single control anywhere in the frame that has only a counter or
 * a mark beside the listed name. In each of these cases the answer carries the new
 * name. A field is known by its identifier whatever it is called: typing presses
 * nothing. None of them is taken when a person said yes to the press on a card
 * (single-press.ts `approvedAsNamed`): the yes was for the name on it.
 *
 * Both browsers go by this: `FITTING_SRC` is in-page source, run over the
 * elements each of them finds in its own way (ref-control.ts, ref-search.ts).
 */
import { CLICKABLE_HELPERS } from "./extract-clickables.js";
import type { ControlFacts } from "./control-facts.js";
import { NAME_HELPERS } from "./extract-name.js";
import { sanitizeText } from "./observation-format.js";
import { listedWith } from "./observation.js";
import type { DurableRef } from "./observation-types.js";
import { OWN_SRC } from "./press-point.js";
import { rowOfName } from "./ref-row.js";
import { asksAboutAnother } from "./single-press.js";
import { stableSelectors, type StableSelector } from "./stable-ids.js";

/** What the elements were found by. `sole`: no other listed control had the key.
 *  `changed`: one that is called something else is looked for, not the name. */
export type FitWay =
  | { by: "key"; sole: boolean; changed?: boolean }
  | { by: "role"; sameTag: boolean }
  | { by: "tag" }
  | { by: "address"; changed?: boolean }
  | { by: "begins" };

export interface Fit {
  /** The elements that are the ref, as far as can be told; more than one only by a shared key. */
  at: number[];
  /** It is called what it was listed as. */
  same?: boolean;
  /** What it is called now, when that is something else. */
  now?: string;
  /** The same control, for whoever judges it before it is pressed. */
  is?: ControlFacts;
  /** How many fit, when nothing tells them apart. */
  unclear?: number;
}

/** What the page script is told of the ref. */
export function refFacts(ref: DurableRef) {
  const beside = listedWith(ref).filter((other) => other.frameUrl === ref.frameUrl && JSON.stringify(other.frame) === JSON.stringify(ref.frame));
  const keysOf = (r: DurableRef) => stableSelectors(r.ids, r.tag).map((s) => s.sel);
  const taken = new Set(beside.flatMap(keysOf));
  return {
    role: ref.role, name: ref.name, cut: ref.nameCut === true, tag: ref.tag, xpath: ref.xpath, ids: ref.ids ?? {}, row: rowOfName(ref.name),
    rect: ref.rect, alike: ref.alike,
    /** Another name is no matter: whoever presses it asks the owner about it. */
    anyName: asksAboutAnother(),
    /** Where the others listed by the same name were. */
    twins: beside.filter((other) => other.name === ref.name).map((other) => other.xpath),
    others: [...new Set(beside.map((other) => other.name))].filter((name) => name && name !== ref.name),
    exact: stableSelectors(ref.ids, ref.tag).map((s): StableSelector & { sole: boolean } => ({ ...s, sole: s.via === "id" || !taken.has(s.sel) })),
  };
}
export type RefFacts = ReturnType<typeof refFacts>;

/** `(els, p, way, hiddenToo)` → Fit. */
export const FITTING_SRC = `(els, p, way, hiddenToo) => {
${NAME_HELPERS}
${CLICKABLE_HELPERS}
	const flat = (s) => s.toLowerCase();
	const drawn = (el) => {
		if (!el || !el.getBoundingClientRect) return false;
		if (hiddenToo) return true;
		const r = el.getBoundingClientRect();
		if (r.width <= 0 || r.height <= 0) return false;
		const s = getComputedStyle(el);
		return s.visibility !== "hidden" && s.display !== "none";
	};
	const tagged = (el) => !p.tag || String(el.tagName).toLowerCase() === p.tag.toLowerCase();
	const ofKind = (el) => {
		const role = computeRole(el);
		if (role && p.role && role !== p.role) return false;
		return way.by === "key" || way.by === "begins" || (way.by === "role" && !way.sameTag) || tagged(el);
	};
	const read = new Map();
	const nameOf = (el) => {
		if (!read.has(el)) {
			const own = computeRole(el);
			const styled = !own && p.role === "button";
			const listed = listedName(el, own || p.role, styled);
			read.set(el, { name: shownName(listed.name), cut: listed.cut, whole: listed.whole });
		}
		return read.get(el);
	};
	// A row's text may have been cut or changed around a control that has none of its own.
	const inRow = (el) => !p.row || (el.textContent || "").trim() !== "" || rowMatches(rowContext(el), p.row);
	const beforeRow = (name) => { const at = name.lastIndexOf(" · "); return at < 0 ? name : name.slice(0, at); };
	const taken = (el) => p.others.includes(nameOf(el).name);
	const same = (el) => {
		const it = nameOf(el);
		if (it.name === p.name) return it.cut === !!p.cut;
		if (taken(el)) return false;
		if (flat(it.name) === flat(p.name)) return it.cut === !!p.cut;
		return !!p.row && !(el.textContent || "").trim() && flat(beforeRow(it.name)) === flat(beforeRow(p.name)) && inRow(el);
	};
	const found = new Map();
	const at = (xpath, el) => {
		if (!found.has(xpath)) {
			const nodes = [];
			try {
				const doc = docOf(el);
				const all = doc.evaluate(xpath, doc, null, 7, null);
				for (let i = 0; i < all.snapshotLength; i++) nodes.push(all.snapshotItem(i));
			} catch { /* no address, or one this document cannot read */ }
			found.set(xpath, nodes);
		}
		return found.get(xpath).includes(el);
	};
	const atAddress = (el) => at(p.xpath, el);
	const ownOf = ${OWN_SRC};
	const some = (list, test) => { const kept = list.filter(test); return kept.length ? kept : list; };
	const tellApart = (list) => {
		let left = some(list, (el) => nameOf(el).name === p.name);
		if (left.length > 1) left = some(left, (el) => computeRole(el) !== "" || pointerOf(el));
		if (left.length > 1 && !left.some(atAddress)) left = left.filter((el) => !left.some((inner) => inner !== el && el.contains && el.contains(inner)));
		if (left.length === 1) return left;
		// Its place says which only while there are as many of the name as there were.
		const own = left.some(atAddress) || p.alike === undefined || p.alike === list.length ? ownOf(left, p, true) : -1;
		return own < 0 ? left : [left[own]];
	};
	// Its words, without a counter in brackets and signs around them.
	const wordsOf = (name) => name.replace(/[([{]\\s*\\d[\\d.,+ ]*[)\\]}]/g, " ").toLowerCase().match(/[\\p{L}\\p{N}]+/gu) || [];
	const onlyMarked = (now) => { const was = wordsOf(p.name), is = wordsOf(now); return was.length > 0 && was.join(" ") === is.join(" "); };
	// One word with an ending on it ("Save", "Saving"), and every other as it was.
	const ended = (a, b) => { const [short, long] = a.length < b.length ? [a, b] : [b, a]; return /^\\p{L}{3,}$/u.test(short) && long.length >= short.length + 2 && long.startsWith(short.slice(0, -1)); };
	const stillCalled = (now) => {
		const was = wordsOf(p.name), is = wordsOf(now);
		return was.length === 0 || onlyMarked(now) || (was.length === is.length && was.filter((w, i) => w !== is[i]).length === 1 && was.every((w, i) => w === is[i] || ended(w, is[i])));
	};
	const typed = /^(?:textbox|searchbox|combobox|listbox|spinbutton|slider)$/.test(p.role);
	const answer = (list, more) => Object.assign({ at: list.map((el) => els.indexOf(el)) }, more);
	const none = { at: [] };
	const changedTo = (el) => ({ now: nameOf(el).name, is: { name: nameOf(el).name, wholeName: nameOf(el).whole, tag: el.tagName, type: String(el.type || ""), role: computeRole(el), ids: { id: el.getAttribute("id") || undefined, name: el.getAttribute("name") || undefined } } });

	const here = els.filter((el) => drawn(el) && ofKind(el));
	if (way.by === "begins") {
		if (p.cut || !p.name) return none;
		const longer = here.filter((el) => onlyMarked(nameOf(el).name) && !same(el) && !taken(el));
		return longer.length === 1 ? answer(longer, changedTo(longer[0])) : none;
	}
	// One that stands at the address of another control of the name is that one.
	const another = (el) => !atAddress(el) && p.twins.some((xpath) => at(xpath, el));
	const named = here.filter((el) => same(el) && !another(el));
	if (!way.changed) {
		if (named.length === 0) return none;
		const left = tellApart(named);
		if (way.by === "key") return answer(left, { same: true });
		const sure = left.length === 1 && (p.twins.length === 0 || atAddress(left[0]) || ownOf(left, p, true) === 0);
		return sure ? answer(left, { same: true }) : { at: [], unclear: named.length };
	}
	const still = here.filter((el) => !same(el) && !taken(el) && inRow(el));
	if (still.length !== 1 || !(typed || p.anyName || stillCalled(nameOf(still[0]).name))) return none;
	const now = changedTo(still[0]);
	if (way.by === "key") return way.sole ? answer(still, now) : none;
	if (way.by !== "address" || els.length !== 1 || /^\\/\\/[a-z]/i.test(p.xpath)) return none;
	const has = (attr, value) => still[0].getAttribute(attr) === value;
	const keyed = (!p.ids.id || has("id", p.ids.id)) && (!p.ids.name || has("name", p.ids.name)) && (!p.ids.testId || TEST_ID_ATTRS.some((attr) => has(attr, p.ids.testId)));
	return keyed ? answer(still, now) : none;
}`;

/** Elements that can have a listed role, by role; others carry it in the attribute. */
const KINDS: Record<string, string> = {
  button: 'button,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]',
  link: 'a[href],[role="link"]',
  textbox: 'input,textarea,[role="textbox"],[contenteditable="true"],[contenteditable=""]',
  searchbox: 'input[type="search"],[role="searchbox"]',
  combobox: 'select,[role="combobox"]',
  checkbox: 'input[type="checkbox"],[role="checkbox"]',
  radio: 'input[type="radio"],[role="radio"]',
  menuitem: '[role="menuitem"]',
  tab: '[role="tab"]',
};
export const kindSelector = (role: string): string => (/^[\w-]+$/.test(role) ? KINDS[role] ?? `[role="${role}"]` : "");
/** The ref's own tag, for a control with no role of its own. */
export const tagSelector = (tag: string | undefined): string => (tag && /^[\w-]+$/.test(tag) ? tag.toLowerCase() : "");

/** Why no control is the ref's, for the agent; "" when it is simply not there. */
export function whyNone(why: { unclear?: number; frameGone?: boolean }): string {
  if (why.frameGone) return " The frame it was listed in is gone, so nothing was pressed.";
  if (why.unclear === 1) return " One control is called that, and nothing says it is the one that was listed, so it was not used.";
  return why.unclear ? ` ${why.unclear} controls are called that and nothing tells them apart, so none was used.` : "";
}

/** Ends the line of an action on a control that is called something else by now. */
export const nowCalled = (now: string | undefined): string =>
  now === undefined ? "" : now ? ` — it is now called "${sanitizeText(now)}"` : " — it has no name now";
