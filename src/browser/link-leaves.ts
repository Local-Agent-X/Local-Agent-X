/**
 * Whether a link only goes to another page, by its markup: a web address that is
 * not this page, with nothing on the link that names an action, no control
 * inside it, and no press handler inside or around it. Any other attribute is
 * harmless: a site's tools put their own on every link (Vue's data-v-…,
 * Google's data-ved). A handler a script attached cannot be seen, nor what
 * another address does when it is opened.
 *
 * In-page source, spliced into the element scan (extract-script.ts) and into
 * the read of a selector's control (selector-control.ts); declares `linkLeaves`.
 */
export const LINK_LEAVES = `
  // On the link: any handler, a framework's own spelling of one, and what sends a
  // request or puts a question before the click. In or around it: a press handler.
  const NAMES_ACTION = new RegExp('^(?:' + [
    'on', 'ping$', '@', 'v-on:', 'x-on:', 'wire:click', '(?:data-)?ng-click$', 'jsaction$', '(?:data-)?hx-(?:get|post|put|patch|delete|on)(?:$|[:-])',
    'data-(?:method|turbo-method|remote|confirm|turbo-confirm)$', 'up-method$', 'formaction$',
  ].join('|') + ')');
  const HANDLES_PRESS = new RegExp('^(?:on(?:click|dblclick|auxclick|mousedown|mouseup|pointerdown|pointerup|touchstart|touchend)$' +
    '|(?:@|v-on:|x-on:|wire:)click|(?:data-)?ng-click$|(?:data-)?hx-(?:get|post|put|patch|delete)$)');
  const handlesPress = (el) => el.getAttributeNames().some((name) => HANDLES_PRESS.test(name));
  const pressedAround = new Map();
  const handledAround = (el) => {
    if (!el) return false;
    if (!pressedAround.has(el)) pressedAround.set(el, handlesPress(el) || handledAround(el.parentElement));
    return pressedAround.get(el);
  };
  const linkLeaves = (el) => {
    if (el.tagName !== 'A' || el.getAttributeNames().some((name) => NAMES_ACTION.test(name))) return false;
    const written = (el.getAttribute('href') || '').trim();
    const to = String(el.href || '');
    // "" and "#..." are where a script's button puts its address, whatever <base> makes of them.
    if (written === '' || written.startsWith('#') || !/^https?:/i.test(to)) return false;
    if (to.split('#')[0] === String(el.ownerDocument.URL).split('#')[0]) return false;
    if (el.querySelector('a,button,input,select,textarea,summary,[role="button"],[role="link"]')) return false;
    return !handledAround(el.parentElement) && ![...el.querySelectorAll('*')].some(handlesPress);
  };
`;
