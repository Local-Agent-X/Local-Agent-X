/**
 * What the page says about the element a press lands on, and about the page
 * around it: the in-page half of the money check (payment-page.ts decides).
 *
 * One function, run at the moment of the press on the element the press lands
 * on: in external Chrome on Playwright's own handle to it, in the in-app view
 * on what is at the point about to be pressed. It reads structure (tags,
 * types, `autocomplete`, frame and form addresses), never a field's value, and
 * a label only for the card to name the press.
 *
 * Everything here comes from the page, which is not trusted. Payment facts are
 * reasons to ask. `inert` is the one fact that spares a question, so it is
 * read only from what the browser itself does with a native element: a role or
 * an aria attribute is the page's word and counts for nothing.
 */

/** A wallet's own pay button, by the element its maker's script defines. */
const WALLET_BUTTON = [
  "apple-pay-button", "google-pay-button", "paypal-button", "venmo-button", "amazon-pay-button",
  "shop-pay-button", "shopify-accelerated-checkout", "shopify-accelerated-checkout-cart",
  ".gpay-button", ".apple-pay-button", ".amazonpay-button-container",
].join(",");

export type PressHow = "click" | "enter" | "enter-with-modifier" | "space";

/** `(target, how) => PressFacts`, as page source. `target` is the element, or
 *  null for "whatever has focus". */
const READ_PRESS = `(target, how) => {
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
  let cardField = false;
  const frames = [];
  const walk = (root, owner, depth) => {
    for (const f of root.querySelectorAll('[autocomplete*="cc-" i]')) {
      if (!cardField && /(^|\\s)cc-/i.test(attr(f, "autocomplete")) && seen(f, owner)) cardField = true;
    }
    for (const n of root.querySelectorAll("*")) {
      if (n.shadowRoot && depth < 8) walk(n.shadowRoot, owner, depth + 1);
      if (n.tagName !== "IFRAME" && n.tagName !== "FRAME") continue;
      if (!seen(n, owner)) continue;
      let inner = null;
      try { inner = n.contentDocument; } catch (e) { inner = null; }
      if (inner && inner.defaultView) { if (depth < 8) walk(inner, inner, depth + 1); }
      else if (n.src && frames.length < 60) frames.push(String(n.src));
    }
  };
  walk(top.document, top.document, 0);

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
  const saysButton = named && /^(submit|button|image|reset)$/.test(String(named.type || "")) && named.tagName === "INPUT";
  const isBody = !named || named === doc.body || named === doc.documentElement;
  const label = isBody ? "" : clean(attr(named, "aria-label") || (saysButton ? named.value || attr(named, "alt") : "") || (named.tagName === "INPUT" || named.tagName === "FORM" ? "" : (named.textContent || "").slice(0, 400)) || attr(named, "title") || attr(named, "placeholder"));
  const pressedFrame = el && (el.tagName === "IFRAME" || el.tagName === "FRAME") ? String(el.src || "") : "";
  return {
    url: String(top.location.href),
    cardField, frames, pressedFrame, inert,
    wallet: !!el && !!up(el, ${JSON.stringify(WALLET_BUTTON)}),
    formTo: form ? absolute(attr(act, "formaction") || attr(form, "action"), doc) : "",
    label, tag: named ? named.tagName : "",
    ident: clean([attr(named, "id"), attr(named, "name")].join(" ")),
  };
}`;

/** For Playwright's `handle.evaluate`, which sends a function's source to the
 *  page and calls it there (a string it would only evaluate): the element a click on this one lands on is the one judged, so a
 *  button or a frame at its middle is seen as itself. */
export const pressOnElement = new Function("el", `
  const middle = () => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  const win = el.ownerDocument.defaultView;
  let at = middle();
  if (at.x < 0 || at.y < 0 || at.x > win.innerWidth || at.y > win.innerHeight) { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); at = middle(); }
  const root = el.getRootNode();
  const hit = root.elementFromPoint ? root.elementFromPoint(at.x, at.y) : null;
  return (${READ_PRESS})(hit && el.contains(hit) ? hit : el, "click");
`) as (el: unknown) => unknown;

/** The element at a point of the main page (CSS px): what a real mouse press
 *  there reaches, down through same-site frames and open shadow roots. */
export function pressAtPointScript(x: number, y: number): string {
  return `(() => {
  let root = document, lx = ${JSON.stringify(x)}, ly = ${JSON.stringify(y)}, el = null;
  for (let i = 0; i < 16; i++) {
    const hit = root.elementFromPoint(lx, ly);
    if (!hit || hit === el) break;
    el = hit;
    if (el.shadowRoot) { root = el.shadowRoot; continue; }
    if (el.tagName !== "IFRAME" && el.tagName !== "FRAME") break;
    let inner = null;
    try { inner = el.contentDocument; } catch (e) { inner = null; }
    if (!inner) break;
    const r = el.getBoundingClientRect();
    lx -= r.left + el.clientLeft; ly -= r.top + el.clientTop;
    root = inner;
  }
  return (${READ_PRESS})(el || document.documentElement, "click");
})()`;
}

/** The element an in-page expression resolves to (a selector click that has no
 *  clear point). */
export function pressOnQueryScript(query: string): string {
  return `(() => { const el = ${query}; return el && !el.bad ? (${READ_PRESS})(el, "click") : null; })()`;
}

/** Whatever has focus, for a key. */
export function pressOnFocusScript(how: PressHow): string {
  return `(${READ_PRESS})(null, ${JSON.stringify(how)})`;
}
