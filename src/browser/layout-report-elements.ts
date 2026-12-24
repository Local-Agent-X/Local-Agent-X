/**
 * The element half of the layout diagnostic script: what a listed element's row
 * holds, and the walk that measures every element and lists the ones that
 * overflow or are fixed/sticky. Statements of the script layout-report.ts
 * builds, as STRINGS (it is not TypeScript that runs here), so the rules in
 * that file's header hold for this one.
 */

/** One element's row. Reads from the script around it: `B`, the label and
 *  selector caps, `str`, `val`, `num`. Declares: round, rnum, describe, label,
 *  rectOf, row. */
export const LAYOUT_REPORT_ELEMENT_ROW = `  const round = (n) => B.round(n * 100) / 100;
  // A rect field: through num (so a page-owned getBoundingClientRect that
  // returns NaN is null and named), then rounded.
  const rnum = (v, name) => { const n = num(v, name); return n === null ? null : round(n); };
  // tag#id, else tag + up to 2 classes + :nth-of-type among same-tag
  // siblings; cut to SELECTOR_CHARS because an id or class is page text.
  const describe = (el) => {
    const tag = B.slower.call(B.String(el.tagName));
    if (el.id) return str(tag + "#" + el.id, SELECTOR_CHARS);
    let out = tag;
    const raw = typeof el.className === "string" ? el.className : "";
    const parts = B.ssplit.call(B.strim.call(raw), /\\s+/);
    let taken = 0;
    for (let i = 0; i < parts.length && taken < 2; i++) if (parts[i]) { out += "." + parts[i]; taken++; }
    const kids = el.parentElement ? el.parentElement.children : null;
    let sameTag = 0, ordinal = 0;
    for (let i = 0; kids && i < kids.length; i++) {
      if (kids[i].tagName !== el.tagName) continue;
      sameTag++;
      if (kids[i] === el) ordinal = sameTag;
    }
    if (sameTag > 1) out += ":nth-of-type(" + ordinal + ")";
    return str(out, SELECTOR_CHARS);
  };
  // Bounded label: at most LABEL_NODES nodes visited and LABEL_COLLECT chars
  // collected before the last text node is appended whole, then cut to
  // LABEL_CHARS. The early return inside collect() shortens the display label
  // of one element and touches no count or flag.
  const label = (el) => {
    let out = "", budget = LABEL_NODES;
    const collect = (node) => {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (budget <= 0 || out.length >= LABEL_COLLECT) return;
        budget--;
        if (c.nodeType === 3) out += c.nodeValue || "";
        else if (c.nodeType === 1) collect(c);
      }
    };
    collect(el);
    return str(B.strim.call(B.sreplace.call(out, /\\s+/g, " ")), LABEL_CHARS).value;
  };
  const rectOf = (r, name) => ({
    x: rnum(r.x, name + ".rect.x"), y: rnum(r.y, name + ".rect.y"),
    width: rnum(r.width, name + ".rect.width"), height: rnum(r.height, name + ".rect.height"),
    right: rnum(r.right, name + ".rect.right"), bottom: rnum(r.bottom, name + ".rect.bottom"),
  });
  const row = (el, cs, r, name) => {
    const sel = describe(el);
    const out = { selector: sel.value };
    if (sel.truncated) out.selectorTruncated = true;
    out.text = label(el);
    out.position = val(cs.position);
    out.rect = rectOf(r, name);
    out.backgroundColor = val(cs.backgroundColor);
    out.zIndex = val(cs.zIndex);
    return out;
  };`;

/** The element walk. Runs after the row helpers above and after the script's
 *  scalar reads. Reads: `B`, CAP, SCAN, `vw`, `num`, `round`, `row`. Declares the
 *  two sorted lists, the open shadow roots whose sheets the CSS walk visits, and
 *  the counts of what was seen and skipped. */
export const LAYOUT_REPORT_ELEMENT_SCAN = `  // COUNTED: scanTruncated is true only when at least one node past SCAN
  // existed and was skipped; it feeds BOTH reason fields (see below).
  const allNodes = document.querySelectorAll("*");
  const scanCapped = allNodes.length > SCAN;
  const nodes = B.slice.call(allNodes, 0, SCAN);
  const overflowing = [];
  const stuck = [];
  // querySelectorAll("*") pierces neither shadow roots nor iframe documents.
  // Open shadow roots are collected so their sheets can be walked below -
  // COUNTED: the CAP on that list shows as shadowRootCount > shadowRootsSeen.
  // iframes are counted so the reader knows they exist.
  const shadowRootsSeen = [];
  let shadowRootCount = 0, iframeCount = 0, sameOriginIframeCount = 0, hiddenSkipped = 0, zeroSizeSkipped = 0;
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const root = el.shadowRoot || null;
    if (root) { shadowRootCount++; if (shadowRootsSeen.length < CAP) B.push.call(shadowRootsSeen, root); }
    if (el.tagName === "IFRAME") {
      iframeCount++;
      // The iframe is already in iframeCount; this catch only means it is
      // cross-origin, i.e. not in the same-origin subset.
      try { if (el.contentDocument) sameOriginIframeCount++; } catch (e) { /* cross-origin */ }
    }
    const cs = getComputedStyle(el);
    // COUNTED: display:none / visibility:hidden elements are not measured.
    // A visibility:hidden box can still widen the document, so the number
    // skipped is reported rather than the skip being silent.
    if (cs.display === "none" || cs.visibility === "hidden") { hiddenSkipped++; continue; }
    const r = el.getBoundingClientRect();
    // COUNTED: a zero-size rect is not measured for overflow (reported as
    // zeroSizeElementsSkipped). Any positive rounded overflow is listed; there
    // is no sub-pixel tolerance beyond the 2-decimal rounding.
    if (r.width > 0 && r.height > 0) {
      const overRight = B.max(0, round(r.right - vw));
      const overLeft = B.max(0, round(-r.left));
      if (overRight > 0 || overLeft > 0) {
        const name = "overflowingElements[" + overflowing.length + "]";
        const o = row(el, cs, r, name);
        o.overflowRightPx = num(overRight, name + ".overflowRightPx");
        o.overflowLeftPx = num(overLeft, name + ".overflowLeftPx");
        B.push.call(overflowing, o);
      }
    } else { zeroSizeSkipped++; }
    if (cs.position === "fixed" || cs.position === "sticky") B.push.call(stuck, row(el, cs, r, "fixedAndStickyElements[" + stuck.length + "]"));
  }
  B.sort.call(overflowing, (a, b) => (b.overflowRightPx + b.overflowLeftPx) - (a.overflowRightPx + a.overflowLeftPx));
  B.sort.call(stuck, (a, b) => a.rect.y - b.rect.y);`;
