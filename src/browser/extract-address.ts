/**
 * An element's durable address, as the snapshot extractor (extract-script.ts)
 * records it: in-page JavaScript source spliced into EXTRACTOR_SCRIPT, closing
 * over the extractor's own `docOf`.
 *
 *   - idCountsFor / isUniqueId: whether an id names one element in its own
 *     document (a duplicated id resolves to whichever copy comes first, so it
 *     is no identifier);
 *   - computeXPath: an XPath that resolves back to the element, anchored at
 *     the nearest unique id.
 *
 * Moved out of extract-script.ts whole, unchanged, when the clickable-icon
 * pass (extract-clickables.ts) grew it.
 */
export const ADDRESS_HELPERS = `
  // id -> occurrence count, per document. Built once per root instead of a
  // querySelectorAll per element, and it is what makes "is this id unique?"
  // answerable for iframe elements at all (the old check queried the MAIN
  // document, where a frame's id simply does not exist).
  const idCountsFor = (doc) => {
    const counts = new Map();
    for (const node of doc.querySelectorAll('[id]')) {
      const key = node.getAttribute('id');
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  };
  const isUniqueId = (el, root) => {
    const id = el.getAttribute && el.getAttribute('id');
    if (!id) return false;
    const counts = root && root.idCounts ? root.idCounts : idCountsFor(docOf(el));
    return counts.get(id) === 1;
  };

  const XPATH_ID = /^[A-Za-z_][\\w-]*$/;
  const XPATH_DEPTH_CAP = 12;

  /**
   * An XPath that RESOLVES BACK to this element.
   *
   * The previous walk stopped at <body> and then prefixed "/", producing
   * "/div[1]/input[1]" — an ABSOLUTE path whose first step looks for a <div>
   * child of the document node. In HTML the document's only element child is
   * <html>, so that path matched NOTHING, for every element without a unique
   * id. Verified in Chromium, 2026-07-25. The xpath strategy was therefore dead
   * on arrival in both chains, and since \`fill\` has no coords fallback, a form
   * field whose role+name match failed had nothing left at all.
   *
   * Three shapes now, strongest first:
   *   //*[@id="x"]              the element itself has a unique id
   *   //*[@id="x"]/div[2]/…     anchored at the nearest unique-id ANCESTOR —
   *                             short, and survives re-layout above the anchor
   *   /html[1]/body[1]/…        full path from the document root
   * A path truncated by the depth cap becomes "//" + the tail, which is
   * ambiguous (first match wins) but at least evaluable — the old form could
   * not match at all.
   */
  function computeXPath(el, root) {
    if (el.id && XPATH_ID.test(el.id) && isUniqueId(el, root)) {
      return '//*[@id="' + el.id + '"]';
    }
    const segments = [];
    let node = el;
    while (node && node.nodeType === 1) {
      const id = node.getAttribute && node.getAttribute('id');
      if (node !== el && id && XPATH_ID.test(id) && isUniqueId(node, root)) {
        return '//*[@id="' + id + '"]/' + segments.join('/');
      }
      let idx = 1;
      let sib = node.previousElementSibling;
      while (sib) {
        if (sib.tagName === node.tagName) idx++;
        sib = sib.previousElementSibling;
      }
      segments.unshift(node.tagName.toLowerCase() + '[' + idx + ']');
      if (segments.length > XPATH_DEPTH_CAP) return '//' + segments.join('/');
      node = node.parentElement;  // null at documentElement — the walk ends there
    }
    return '/' + segments.join('/');
  }
`;
