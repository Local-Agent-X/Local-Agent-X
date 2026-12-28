/**
 * What the page says about the element a press lands on, and about the page
 * around it: the in-page half of the money check (payment-page.ts decides).
 *
 * Run at the moment of the press, on what the press lands on: the element at
 * the point about to be pressed, or whatever has focus.
 * It reads structure (tags, types, a field's name, frame and form addresses),
 * never a field's value, and a label for the card to name the press.
 *
 * It runs apart from the page's own scripts (an isolated world, in both
 * browsers), so a page that replaces `querySelectorAll` changes nothing here.
 * The elements themselves are still the page's, which is not trusted: what
 * they say is a reason to ask. What spares a question is read from what the
 * browser itself does with a native element: a role or an aria attribute is
 * the page's word and counts for nothing.
 */
import { CARD_FIELD_WORDS, PLAIN_WORDS } from "./card-field-words.js";
import { MESSAGE_ELEMENTS } from "./payment-frames.js";

/** A wallet's own pay button, by the element its maker's script defines. */
const WALLET_BUTTON = [
  "apple-pay-button", "google-pay-button", "paypal-button", "venmo-button", "amazon-pay-button",
  "shop-pay-button", "shopify-accelerated-checkout", "shopify-accelerated-checkout-cart",
  ".gpay-button", ".apple-pay-button", ".amazonpay-button-container",
].join(",");

/** What an element whose inside is sealed (a closed shadow root) is called when
 *  it holds a card form. The in-app browser can't look inside one, so there a
 *  sealed form under any other name goes unseen; external Chrome opens it
 *  (isolated-read.ts). */
const SEALED_CARD = /\b(?:credit ?card|(?:card|cc) (?:number|form|fields?|inputs?|element|details|entry)|(?:payment|checkout|pay) (?:form|fields?|card|element|details|entry|method)|kreditkarte)\b/;

export type PressHow = "click" | "enter" | "enter-with-modifier" | "space";

/** Page source of `(keep) => PressFacts`. `keep` is an object that is handed
 *  the elements a later look inside needs, or null. */
export type PressRead = string;

/** The read as an expression, for a world that keeps nothing. */
export const asExpression = (read: PressRead): string => `(${read})(null)`;

const words = (re: RegExp): string => `new RegExp(${JSON.stringify(re.source)})`;

/**
 * `(root, owner) => surface`: every card field and frame on screen under a
 * document or a shadow root, down through same-site frames and open roots.
 */
const READ_SURFACE = `(start, startDoc) => {
  const plain = ${PLAIN_WORDS};
  const attr = (el, name) => el.getAttribute(name) || "";
  const seen = (el, doc) => {
    const r = el.getBoundingClientRect();
    // Inside its border: a frame of one pixel is five with the default one.
    if (el.clientWidth <= 2 || el.clientHeight <= 2) return false;
    const win = doc.defaultView;
    if (r.right + win.scrollX <= 0 || r.bottom + win.scrollY <= 0) return false;
    if (win.getComputedStyle(el).visibility !== "visible") return false;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement || (e.getRootNode().host || null)) {
      if (parseFloat(win.getComputedStyle(e).opacity) === 0) return false;
    }
    return true;
  };
  const NUMBER = ${words(CARD_FIELD_WORDS.number)}, EXPIRY = ${words(CARD_FIELD_WORDS.expiry)}, CODE = ${words(CARD_FIELD_WORDS.code)}, CARDS_CODE = ${words(CARD_FIELD_WORDS.codeOfACard)}, SEALED = ${words(SEALED_CARD)};
  const says = (el) => {
    const none = { field: false, number: false, expiry: false, code: false };
    if (el.tagName === "INPUT" ? /^(hidden|checkbox|radio|submit|button|image|reset|file)$/i.test(el.type) : el.tagName !== "SELECT") return none;
    const auto = attr(el, "autocomplete");
    const names = [attr(el, "name"), attr(el, "id"), attr(el, "placeholder"), attr(el, "aria-label"), auto, ...[...(el.labels || [])].map((l) => l.textContent)].map(plain);
    const any = (re) => names.some((n) => re.test(n));
    return { field: /(^|\\s)cc-/i.test(auto) || any(CARDS_CODE), number: any(NUMBER), expiry: any(EXPIRY), code: any(CODE) };
  };
  const holder = (el) => {
    for (let e = el; e; e = e.parentElement || (e.getRootNode().host || null)) {
      if (e.matches && e.matches(${JSON.stringify(Object.keys(MESSAGE_ELEMENTS).join(","))})) return [e.tagName.toLowerCase(), ...[...e.classList].map((c) => "." + c)];
    }
    return [];
  };
  // An element drawn from a root it will not show: nothing of its own to draw.
  const sealed = (el) => {
    if (el.shadowRoot || !(el.tagName.includes("-") || /^(DIV|SPAN|SECTION|ARTICLE|MAIN|ASIDE|HEADER|FOOTER|NAV|P)$/.test(el.tagName))) return false;
    if (el.clientWidth < 40 || el.clientHeight < 12) return false;
    if ([...el.childNodes].some((c) => c.nodeType === 3 && c.data.trim())) return false;
    return ![...el.children].some((c) => c.getClientRects().length > 0);
  };
  const card = { field: false, number: false, expiry: false, code: false };
  const frames = [], closed = [], hosts = new Set();
  let sealedCard = false;
  const walk = (root, owner, depth) => {
    for (const n of root.querySelectorAll("*")) {
      if (n.shadowRoot && depth < 8) walk(n.shadowRoot, owner, depth + 1);
      const tag = n.tagName;
      if (tag === "INPUT" || tag === "SELECT") {
        const s = says(n);
        if ((s.field || s.number || s.expiry || s.code) && seen(n, owner)) for (const k in card) card[k] = card[k] || s[k];
      } else if (tag === "IFRAME" || tag === "FRAME") {
        if (!seen(n, owner)) continue;
        let inner = null;
        try { inner = n.contentDocument; } catch (e) { inner = null; }
        // One still on its way shows an empty page of this site until it is there.
        const coming = !!inner && inner.URL === "about:blank" && /^https?:/i.test(n.src);
        if (inner && inner.defaultView && !coming) { if (depth < 8) walk(inner, inner, depth + 1); }
        else if (/^https?:/i.test(n.src)) frames.push({ src: String(n.src).slice(0, 2000), holder: holder(n) });
      } else if (n.childElementCount === 0 || tag.includes("-")) {
        if (!sealed(n) || !seen(n, owner)) continue;
        if (tag.includes("-")) { closed.unshift(n); sealedCard = sealedCard || SEALED.test(plain([tag, n.id, n.className, attr(n, "name"), attr(n, "aria-label")].join(" "))); }
        else closed.push(n);
      }
    }
  };
  walk(start, startDoc, 0);
  return { card, frames, closed, sealedCard, says };
}`;

/** `(target, how, keep) => PressFacts`. `target` is the element, or null for
 *  "whatever has focus". */
const READ_PRESS = `(target, how, keep) => {
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,label,[contenteditable=""],[contenteditable="true"]';
  const up = (el, sel) => {
    for (let n = el, i = 0; n && i < 20; i++) {
      const hit = n.closest ? n.closest(sel) : null;
      if (hit) return hit;
      const root = n.getRootNode ? n.getRootNode() : null;
      n = root && root.host ? root.host : null;
    }
    return null;
  };
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const clean = (s) => String(s || "").replace(/\\s+/g, " ").trim().slice(0, 80);
  const absolute = (to, doc) => { try { return new URL(to || doc.URL, doc.baseURI).href; } catch (e) { return ""; } };

  // The element the press lands on: focus is followed into frames and shadow roots.
  let el = target;
  if (!el) {
    el = document.activeElement;
    for (let i = 0; i < 16 && el; i++) {
      let next = null;
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") { try { next = el.contentDocument && el.contentDocument.activeElement; } catch (e) { next = null; } }
      else if (el.shadowRoot) next = el.shadowRoot.activeElement;
      if (!next) break;
      el = next;
    }
  }
  const doc = (el && el.ownerDocument) || document;

  // The page around it, from the outermost document this one may read.
  let top = doc.defaultView;
  try { while (top.parent !== top && top.parent.document) top = top.parent; } catch (e) { /* a parent on another site */ }
  const around = (${READ_SURFACE})(top.document, top.document);

  // What the browser itself does with the press.
  let act = el ? up(el, INTERACTIVE) : null;
  if (act && act.tagName === "LABEL" && act.control) act = act.control;
  const tag = act ? act.tagName : "";
  const type = tag === "INPUT" ? String(act.type || "text").toLowerCase() : tag === "BUTTON" ? String(act.type || "submit").toLowerCase() : "";
  const holdsText = tag === "TEXTAREA" || (!!act && act.isContentEditable === true) || (tag === "INPUT" && !/^(submit|button|image|reset|checkbox|radio|file)$/.test(type));
  const form = (act && act.form) || (el ? up(el, "form") : null);
  const here = top.location.href.split("#")[0];
  const link = tag === "A" && !attr(act, "onclick") && attr(act, "role").toLowerCase() !== "button" && /^https?:/i.test(act.href) && act.href.split("#")[0] !== here;
  let inert = false;
  if (tag === "BUTTON" || tag === "INPUT" && /^(submit|button|image)$/.test(type)) inert = type === "reset";
  else if (type === "reset") inert = true;
  else if (how === "click") inert = link || holdsText || tag === "SELECT" || type === "checkbox" || type === "radio" || type === "file" || (tag === "SUMMARY" && !!act.parentElement && act.parentElement.tagName === "DETAILS");
  else if (how === "space") inert = holdsText || tag === "SELECT" || type === "checkbox" || type === "radio" || tag === "A" || tag === "SUMMARY" || !el || el === doc.body || el === doc.documentElement;
  else if (how === "enter") inert = link || tag === "TEXTAREA" || (tag !== "INPUT" && holdsText) || tag === "SELECT" || tag === "SUMMARY";

  // Enter in a field presses its form's own button.
  let named = act || el;
  if (form && holdsText && how !== "click" && how !== "space") {
    named = [...form.elements].find((c) => /^(submit|image)$/.test(String(c.type || "")) && !c.disabled) || form;
  }
  // A form of its own that sends what the person typed in it and no card: no
  // card field, frame or drawn-from-elsewhere element is inside it.
  const inForm = form ? [...form.querySelectorAll("*")] : [];
  const ownForm = !!form && !!named && named.form === form && /^(submit|image)$/.test(String(named.type || ""))
    && inForm.some((f) => f.tagName === "INPUT" && /^(text|search|tel|number|email)$/.test(f.type) && f.getClientRects().length > 0)
    && !inForm.some((f) => f.tagName === "IFRAME" || f.shadowRoot || around.closed.includes(f) || Object.values(around.says(f)).includes(true));

  const saysButton = named && /^(submit|button|image|reset)$/.test(String(named.type || "")) && named.tagName === "INPUT";
  const isBody = !named || named === doc.body || named === doc.documentElement;
  const label = isBody ? "" : clean(attr(named, "aria-label") || (saysButton ? named.value || attr(named, "alt") : "") || (named.tagName === "INPUT" || named.tagName === "FORM" ? "" : (named.textContent || "").slice(0, 400)) || attr(named, "title") || attr(named, "placeholder"));
  const inFrame = !!el && (el.tagName === "IFRAME" || el.tagName === "FRAME");
  if (keep) { keep.frame = inFrame ? el : null; keep.closed = around.closed.slice(0, 30); }
  return {
    url: String(top.location.href),
    card: around.card, frames: around.frames, sealedCard: around.sealedCard, sealed: Math.min(30, around.closed.length),
    inFrame, pressedFrame: inFrame ? String(el.src || "") : "",
    inert, link: link && inert, ownForm,
    wallet: !!el && !!up(el, ${JSON.stringify(WALLET_BUTTON)}),
    formTo: form ? absolute(attr(act, "formaction") || attr(form, "action"), doc) : "",
    label, tag: named ? named.tagName : "",
    ident: clean([attr(named, "id"), attr(named, "name")].join(" ")),
  };
}`;

/** For a sealed shadow root the debugger opened: `function () { … this … }`. */
export const SURFACE_OF_ROOT = `function () { const { card, frames } = (${READ_SURFACE})(this, this.ownerDocument); return { card, frames }; }`;

/** The element at a point of the main page (CSS px): what a real mouse press
 *  there reaches, down through same-site frames and open shadow roots. For a
 *  frame it can't enter, `at` is the point inside it. */
export function pressAtPoint(x: number, y: number): PressRead {
  return `(keep) => {
  let root = document, lx = ${JSON.stringify(x)}, ly = ${JSON.stringify(y)}, el = null, at = null;
  for (let i = 0; i < 16; i++) {
    const hit = root.elementFromPoint(lx, ly);
    if (!hit || hit === el) break;
    el = hit;
    if (el.shadowRoot) { root = el.shadowRoot; continue; }
    if (el.tagName !== "IFRAME" && el.tagName !== "FRAME") break;
    // A frame drawn larger or smaller than it is laid out.
    const r = el.getBoundingClientRect(), sx = r.width / el.offsetWidth || 1, sy = r.height / el.offsetHeight || 1;
    lx = (lx - r.left) / sx - el.clientLeft; ly = (ly - r.top) / sy - el.clientTop;
    let inner = null;
    try { inner = el.contentDocument; } catch (e) { inner = null; }
    if (!inner) { at = { x: lx, y: ly }; break; }
    root = inner;
  }
  return { ...(${READ_PRESS})(el || document.documentElement, "click", keep), at };
}`;
}

/** The element an in-page expression resolves to (a selector click that has no
 *  clear point). One that is not there is judged as the page itself. */
export function pressOnQuery(query: string): PressRead {
  return `(keep) => { const el = ${query}; return (${READ_PRESS})(el && !el.bad ? el : document.documentElement, "click", keep); }`;
}

/** Whatever has focus, for a key. */
export function pressOnFocus(how: PressHow): PressRead {
  return `(keep) => (${READ_PRESS})(null, ${JSON.stringify(how)}, keep)`;
}
