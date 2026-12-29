/**
 * What is said of the control a click takes, for the gates that judge it before
 * it is pressed (tools/browser-tools/pressed-control.ts): the same name the
 * snapshot lists it by, and the whole of that name when the list has cut it.
 */
import { CLICKABLE_HELPERS } from "./extract-clickables.js";
import { NAME_HELPERS } from "./extract-name.js";
import { LINK_LEAVES } from "./link-leaves.js";
import type { DurableRef } from "./observation-types.js";

export type ControlFacts = Pick<DurableRef, "name" | "wholeName" | "leaves" | "ids" | "tag" | "type" | "role" | "frameUrl"> & {
  /** The language its document declares, where it was read from the page itself. */
  lang?: string;
};

/** Declares `factsOf(el)`. In-page source. */
export const FACTS_HELPERS = `
${NAME_HELPERS}
${CLICKABLE_HELPERS}
${LINK_LEAVES}
	const factsOf = (el) => {
		const own = computeRole(el);
		const listed = listedName(el, own || 'button', !own);
		const html = el.ownerDocument && el.ownerDocument.querySelector(':root');
		return {
			tag: el.tagName, type: String(el.type || ''), role: own, lang: ((html && html.getAttribute('lang')) || '').slice(0, 35),
			name: shownName(listed.name), wholeName: listed.whole, leaves: linkLeaves(el),
			ids: { id: el.getAttribute('id') || undefined, name: el.getAttribute('name') || undefined },
		};
	};
`;

const READ_MS = 6_000;

/** A read before a press: null when the page cannot say, or not in time. */
export async function readInTime(read: () => Promise<ControlFacts | null>): Promise<ControlFacts | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), READ_MS); });
  try { return await Promise.race([read().catch(() => null /* moving on: it cannot say */), late]); } finally { clearTimeout(timer); }
}
