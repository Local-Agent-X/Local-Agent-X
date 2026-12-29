/**
 * What a document says about the element a press lands on, and about itself:
 * the in-page half of the money check (payment-page.ts decides).
 *
 * Run at the moment of the press, in each document on screen by itself
 * (isolated-read.ts), and in the one the press lands in on the element at the
 * point about to be pressed, or whatever has focus. It reads structure (tags,
 * types, a field's name, frame and form addresses), never a field's value, and
 * a label for the card to name the press.
 *
 * It runs apart from the page's own scripts (an isolated world, in both
 * browsers), so a page that replaces `querySelectorAll` changes nothing here,
 * and it asks every question of the browser's own functions: a form with a
 * field named `tagName` answers `form.tagName` with that field.
 * The elements themselves are still the page's, which is not trusted: what
 * they say is a reason to ask. What spares a question is read from what the
 * browser itself does with a native element: a role or an aria attribute is
 * the page's word and counts for nothing, but for `opens` (below).
 *
 * `controls` is the control the press lands on as the snapshot names it
 * (control-facts.ts): what a yes was given for, and what the gates judged, are
 * told from what is there now by that name, in this same read (press-guard.ts).
 */
import { CARD_FIELD_WORDS, PLAIN_WORDS } from "./card-field-words.js";
import { MESSAGE_ELEMENTS } from "./payment-frames.js";
import { FACTS_HELPERS } from "./control-facts.js";

/** A wallet's own pay button, by the element its maker's script defines. */
const WALLET_BUTTON = [
  "apple-pay-button", "google-pay-button", "paypal-button", "venmo-button", "amazon-pay-button",
  "shop-pay-button", "shopify-accelerated-checkout", "shopify-accelerated-checkout-cart",
  ".gpay-button", ".apple-pay-button", ".amazonpay-button-container",
].join(",");

export type PressHow = "click" | "enter" | "enter-with-modifier" | "space";

/** Page source of `(keep) => facts`. `keep` is an object of the reader's: it
 *  brings `roots`, the closed shadow roots known by their host, and is handed
 *  `frames` and `pressed`, the frame elements to look into next. */
export type PressRead = string;

const words = (re: RegExp): string => `new RegExp(${JSON.stringify(re.source)})`;

/** The tags that hold a field or a document of their own. */
export const FIELDS_AND_FRAMES = ["input", "select", "textarea", "iframe", "frame", "object", "embed"] as const;

/** The browser's own way to each answer, whatever the page names its fields. */
const ASK = `
  const getter = (C, k) => { const g = Object.getOwnPropertyDescriptor(C.prototype, k).get; return (o) => g.call(o); };
  const method = (C, k) => { const f = C.prototype[k]; return (o, ...a) => f.apply(o, a); };
  const typeOf = getter(Node, "nodeType"), parentOf = getter(Node, "parentElement"), rootOf = method(Node, "getRootNode"), docOf = getter(Node, "ownerDocument"), textOf = getter(Node, "textContent");
  const nameOf = getter(Element, "localName"), openRoot = getter(Element, "shadowRoot"), wide = getter(Element, "clientWidth"), high = getter(Element, "clientHeight");
  const boxOf = method(Element, "getBoundingClientRect"), boxesOf = method(Element, "getClientRects"), is = method(Element, "matches"), nearest = method(Element, "closest"), classesOf = getter(Element, "classList"), read = method(Element, "getAttribute");
  const find = { 1: method(Element, "querySelectorAll"), 9: method(Document, "querySelectorAll"), 11: method(DocumentFragment, "querySelectorAll") };
  const at = { 9: method(Document, "elementFromPoint"), 11: method(ShadowRoot, "elementFromPoint") }, focused = { 9: getter(Document, "activeElement"), 11: getter(ShadowRoot, "activeElement") };
  const winOf = getter(Document, "defaultView"), urlOf = getter(Document, "URL"), baseOf = getter(Node, "baseURI"), bodyOf = getter(Document, "body"), htmlOf = getter(Document, "documentElement");
  const all = (root, sel) => find[typeOf(root)](root, sel);
  const tagOf = (el) => (el ? nameOf(el).toUpperCase() : "");
  const attr = (el, name) => (el && read(el, name)) || "";
  const hostOf = (n) => { const r = rootOf(n); return typeOf(r) === 11 && r.host || null; };
  const above = (n) => parentOf(n) || hostOf(n);
  const shadowOf = (el) => openRoot(el) || keep.roots.get(el) || null;
  const isFrame = (tag) => /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(tag);
  const own = document;
`;

/** `(keep) => { url, card, frames }`: every card field and frame on screen in
 *  this document, down through its shadow roots. */
const SURFACE = `() => {
  const plain = ${PLAIN_WORDS};
  const seen = (el) => {
    const r = boxOf(el);
    // Inside its border: a frame of one pixel is five with the default one.
    if (wide(el) <= 2 || high(el) <= 2) return false;
    if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false;
    if (getComputedStyle(el).visibility !== "visible") return false;
    for (let e = el; e; e = above(e)) if (parseFloat(getComputedStyle(e).opacity) === 0) return false;
    return true;
  };
  const NUMBER = ${words(CARD_FIELD_WORDS.number)}, EXPIRY = ${words(CARD_FIELD_WORDS.expiry)}, CODE = ${words(CARD_FIELD_WORDS.code)}, CARDS_CODE = ${words(CARD_FIELD_WORDS.codeOfACard)};
  const says = (el) => {
    const none = { field: false, number: false, expiry: false, code: false }, tag = tagOf(el);
    if (tag === "INPUT" ? /^(hidden|checkbox|radio|submit|button|image|reset|file)$/i.test(el.type) : tag !== "SELECT") return none;
    const auto = attr(el, "autocomplete");
    const names = [attr(el, "name"), attr(el, "id"), attr(el, "placeholder"), attr(el, "aria-label"), auto, ...[...(el.labels || [])].map((l) => textOf(l))].map(plain);
    const any = (re) => names.some((n) => re.test(n));
    return { field: /(^|\\s)cc-/i.test(auto) || any(CARDS_CODE), number: any(NUMBER), expiry: any(EXPIRY), code: any(CODE) };
  };
  const holder = (el) => {
    for (let e = el; e; e = above(e)) {
      if (is(e, ${JSON.stringify(Object.keys(MESSAGE_ELEMENTS).join(","))})) return [nameOf(e), ...[...classesOf(e)].map((c) => "." + c)];
    }
    return [];
  };
  const card = { field: false, number: false, expiry: false, code: false };
  const frames = [], elements = [];
  // The same element has the same number at the next read of this document.
  const known = (keep.known ??= new WeakMap());
  const idOf = (el) => { if (!known.has(el)) known.set(el, keep.last = (keep.last || 0) + 1); return known.get(el); };
  const walk = (root) => {
    for (const n of all(root, "*")) {
      const inside = shadowOf(n), tag = tagOf(n);
      if (inside) walk(inside);
      if (tag === "INPUT" || tag === "SELECT") {
        const s = says(n);
        if ((s.field || s.number || s.expiry || s.code) && seen(n)) for (const k in card) card[k] = card[k] || s[k];
      } else if (isFrame(tag) && n !== keep.pressed && seen(n)) {
        elements.push(n);
        frames.push({ id: performance.timeOrigin + "/" + idOf(n), src: String(n.src || n.data || "").slice(0, 2000), holder: holder(n), takesInput: wide(n) >= 40 && high(n) >= 12 && getComputedStyle(n).pointerEvents !== "none" });
      }
    }
  };
  walk(own);
  keep.frames = elements;
  return { url: String(location.href), card, frames, says };
}`;

/** `(target, how) => facts`. `target` is the element, or null for "whatever
 *  has focus". */
const PRESS = `(target, how) => {
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,label,[contenteditable=""],[contenteditable="true"]';
  const up = (el, sel) => {
    for (let n = el, i = 0; n && i < 20; i++) {
      const hit = nearest(n, sel);
      if (hit) return hit;
      n = hostOf(n);
    }
    return null;
  };
  const clean = (s) => String(s || "").replace(/\\s+/g, " ").trim().slice(0, 80);
  const absolute = (to, doc) => { try { return new URL(to || urlOf(doc), baseOf(doc)).href; } catch (e) { return ""; } };

  // The element the press lands on: focus is followed into shadow roots.
  let el = target;
  if (!el) {
    el = focused[9](own);
    for (let i = 0; i < 16 && el && shadowOf(el); i++) {
      const next = focused[11](shadowOf(el));
      if (!next) break;
      el = next;
    }
  }
  const doc = (el && docOf(el)) || own;
  const inFrame = isFrame(tagOf(el));
  keep.pressed = inFrame ? el : null;
  const around = (${SURFACE})();

  // What the browser itself does with the press.
  let act = el ? up(el, INTERACTIVE) : null;
  if (tagOf(act) === "LABEL" && act.control) act = act.control;
  const tag = tagOf(act);
  const type = tag === "INPUT" ? String(act.type || "text").toLowerCase() : tag === "BUTTON" ? String(act.type || "submit").toLowerCase() : "";
  const holdsText = tag === "TEXTAREA" || (!!act && act.isContentEditable === true) || (tag === "INPUT" && !/^(submit|button|image|reset|checkbox|radio|file)$/.test(type));
  const form = (tag && tag !== "A" && act.form) || (el ? up(el, "form") : null);
  const here = String(location.href).split("#")[0];
  const link = tag === "A" && !attr(act, "onclick") && attr(act, "role").toLowerCase() !== "button" && /^https?:/i.test(act.href) && act.href.split("#")[0] !== here;
  let inert = false;
  if (tag === "BUTTON" || tag === "INPUT" && /^(submit|button|image)$/.test(type)) inert = type === "reset";
  else if (type === "reset") inert = true;
  else if (how === "click") inert = link || holdsText || tag === "SELECT" || type === "checkbox" || type === "radio" || type === "file" || (tag === "SUMMARY" && tagOf(parentOf(act)) === "DETAILS");
  else if (how === "space") inert = holdsText || tag === "SELECT" || type === "checkbox" || type === "radio" || tag === "A" || tag === "SUMMARY" || !el || el === bodyOf(doc) || el === htmlOf(doc);
  else if (how === "enter") inert = link || tag === "TEXTAREA" || (tag !== "INPUT" && holdsText) || tag === "SELECT" || tag === "SUMMARY";

  // A button that sends no form and opens or closes something: by the
  // browser's own doing (a popover, a dialog), or by the page's word for a part
  // of itself that is there and is open or closed just as the page says.
  const opens = tag === "BUTTON" && !(type === "submit" && act.form) && (() => {
    if (act.popoverTargetElement) return true;
    if (act.commandForElement && /^(toggle-popover|show-popover|hide-popover|show-modal|close|request-close)$/.test(act.command)) return true;
    const open = attr(act, "aria-expanded"), id = attr(act, "aria-controls").trim();
    if (!/^(true|false)$/.test(open) || !id || /\\s/.test(id)) return false;
    const part = [...all(rootOf(act), "[id]")].find((n) => attr(n, "id") === id);
    if (!part || part === act) return false;
    const shown = boxOf(part).height > 0 && getComputedStyle(part).visibility === "visible";
    return shown === (open === "true");
  })();

  // Enter in a field presses its form's own button.
  let named = act || el;
  const inForm = form ? [...all(form, "*")] : [];
  if (form && holdsText && how !== "click" && how !== "space") {
    named = [...getter(HTMLFormElement, "elements")(form)].find((c) => /^(submit|image)$/.test(String(c.type || "")) && !c.disabled) || form;
  }
  const submits = !!form && named !== form && named.form === form && /^(submit|image)$/.test(String(named.type || ""));
  const goesTo = submits ? attr(named, "formaction") : "";
  // A form of its own that sends the words the person typed in it and no card:
  // no card field, frame or shadow root is inside it, and it goes where the
  // form says.
  const ownForm = submits && read(named, "formaction") === null
    && inForm.some((f) => tagOf(f) === "INPUT" && /^(text|search|tel|email)$/.test(f.type) && boxesOf(f).length > 0)
    && !inForm.some((f) => isFrame(tagOf(f)) || shadowOf(f) || Object.values(around.says(f)).includes(true));

  // Everything the control is called: what is read on it, and what it is
  // announced as, which the page may word differently.
  const isBody = !named || named === bodyOf(doc) || named === htmlOf(doc), on = tagOf(named);
  const saysButton = on === "INPUT" && /^(submit|button|image|reset)$/.test(String(named.type || ""));
  const byId = (id) => (id ? [...all(rootOf(named), "[id]")].find((n) => attr(n, "id") === id) : null);
  const read1 = isBody ? "" : clean(saysButton ? named.value || attr(named, "alt") : on === "INPUT" || on === "FORM" ? "" : textOf(named).slice(0, 400));
  const announced = isBody ? "" : clean(attr(named, "aria-labelledby").split(/\\s+/).map(byId).filter(Boolean).map((n) => textOf(n).slice(0, 200)).join(" ") || attr(named, "aria-label"));
  const same = read1.toLowerCase() === announced.toLowerCase();
  const label = isBody ? "" : read1 && announced && !same ? clean(read1.slice(0, 40) + " (" + announced.slice(0, 36) + ")") : read1 || announced || clean(attr(named, "title") || attr(named, "placeholder"));
  // The control by the snapshot's own name for it (control-facts.ts). What a
  // frame holds is read in the frame.
  const controls = (() => {
    try {
      ${FACTS_HELPERS}
      if (isFrame(on)) return null;
      if (isBody || on === "FORM") return [];
      return named !== act && named !== el ? [factsOf(named)] : pressedControls(el);
    } catch (e) { return null; /* the page's elements would not be read */ }
  })();
  return {
    url: around.url, card: around.card, frames: around.frames, controls,
    inFrame, pressedFrame: inFrame ? String(el.src || el.data || "") : "",
    inert, link: link && inert, ownForm, opens,
    wallet: !!el && !!up(el, ${JSON.stringify(WALLET_BUTTON)}),
    formTo: form ? absolute(goesTo || attr(form, "action"), doc) : "",
    label, names: [read1, announced].filter(Boolean), tag: on,
    ident: isBody ? "" : clean([attr(named, "id"), attr(named, "name")].join(" ")),
  };
}`;

/** A read of a document's own (filled-fields.ts), asked the browser's own way. */
export const readIn = (body: string): PressRead => `(keep) => {${ASK} ${body} }`;

/** One document's card fields and frames, with no press in it. */
export const READ_SURFACE: PressRead = `(keep) => {${ASK} keep.pressed = null; const { url, card, frames } = (${SURFACE})(); return { url, card, frames }; }`;

/** The element at a point of the document (CSS px): what a real mouse press
 *  there reaches, down through its shadow roots. When that is a frame, `at` is
 *  the point inside it. */
export function pressAtPoint(x: number, y: number): PressRead {
  return `(keep) => {${ASK}
  let root = own, lx = ${JSON.stringify(x)}, ly = ${JSON.stringify(y)}, el = null, inside = null;
  for (let i = 0; i < 16; i++) {
    const hit = at[typeOf(root)](root, lx, ly);
    if (!hit || hit === el) break;
    el = hit;
    if (!shadowOf(el)) break;
    root = shadowOf(el);
  }
  if (isFrame(tagOf(el))) {
    // A frame drawn larger or smaller than it is laid out, its page past its border and padding.
    const r = boxOf(el), sx = r.width / el.offsetWidth || 1, sy = r.height / el.offsetHeight || 1, pad = getComputedStyle(el);
    inside = { x: (lx - r.left) / sx - el.clientLeft - (parseFloat(pad.paddingLeft) || 0), y: (ly - r.top) / sy - el.clientTop - (parseFloat(pad.paddingTop) || 0) };
  }
  return { ...(${PRESS})(el || htmlOf(own), "click"), at: inside };
}`;
}

/** The element an in-page expression resolves to (a selector click that has no
 *  clear point). One that is not there is judged as the page itself. */
export function pressOnQuery(query: string): PressRead {
  return `(keep) => {${ASK} const el = ${query}; return (${PRESS})(el && !el.bad ? el : htmlOf(own), "click"); }`;
}

/** Whatever has focus, for a key. */
export function pressOnFocus(how: PressHow): PressRead {
  return `(keep) => {${ASK} return (${PRESS})(null, ${JSON.stringify(how)}); }`;
}

/** How many of FIELDS_AND_FRAMES a script can reach in this document, with the
 *  closed shadow roots already known. */
export const COUNT_REACHED: PressRead = `(keep) => {${ASK}
  let count = 0;
  const walk = (root) => { for (const n of all(root, "*")) { if (/^(?:${FIELDS_AND_FRAMES.join("|")})$/.test(nameOf(n))) count++; const inside = shadowOf(n); if (inside) walk(inside); } };
  walk(own);
  return count;
}`;

/** `function (...nodes)` on the reader's object: learn the shadow roots this
 *  document's nodes stand in, whichever way they were attached. */
export const LEARN_ROOTS = `function (...nodes) {
  const root = (n) => Node.prototype.getRootNode.call(n);
  for (const n of nodes) {
    if (Object.getOwnPropertyDescriptor(Node.prototype, "ownerDocument").get.call(n) !== document) continue;
    for (let r = root(n); r.nodeType === 11 && r.host; r = root(r.host)) this.roots.set(r.host, r);
  }
}`;
