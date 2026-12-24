/**
 * How a page value enters the layout diagnostic's document and how the
 * document is written: the JSON serializer, the serialized-width cut every page
 * string goes through (`str`, `val`), and the finite-or-named rule every page
 * number goes through (`num`). Statements of the script layout-report.ts builds,
 * as a STRING (it is not TypeScript that runs here), so the rules in that
 * file's header hold for this one.
 *
 * Reads from the script around it: `B`, VALUE_CHARS, NON_NUMERIC_CAP. Declares
 * for the statements after it: toJson, str, val, num, nonNumericFields,
 * nonNumericTruncated.
 */
export const LAYOUT_REPORT_PAGE_VALUES = `  const HEX = "0123456789abcdef";
  const hex4 = (c) => "\\\\u" + HEX[(c >> 12) & 15] + HEX[(c >> 8) & 15] + HEX[(c >> 4) & 15] + HEX[c & 15];
  // Serialized width of one code unit: 2 for the short escapes JSON.stringify
  // writes, 6 for a control char and for the LAYOUT_REPORT_JSON_ESCAPE class
  // (< > [ and U+007F and up), 1 otherwise. SHORT holds the width-2 forms.
  const SHORT = { 8: "\\\\b", 9: "\\\\t", 10: "\\\\n", 12: "\\\\f", 13: "\\\\r", 34: "\\\\\\"", 92: "\\\\\\\\" };
  const width = (c) => (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) ? 2
    : (c < 32 || c === 60 || c === 62 || c === 91 || c >= 127) ? 6 : 1;
  // A JSON string literal, built code unit by code unit rather than by
  // JSON.stringify. Pinned byte-for-byte against JSON.stringify +
  // LAYOUT_REPORT_JSON_ESCAPE by "the script's serializer agrees with
  // JSON.stringify + LAYOUT_REPORT_JSON_ESCAPE over the whole UTF-16 range".
  const jsonStr = (s) => {
    let out = "\\"";
    for (let i = 0; i < s.length; i++) {
      const c = B.charCodeAt.call(s, i), w = width(c);
      out += w === 2 ? SHORT[c] : w === 6 ? hex4(c) : s[i];
    }
    return out + "\\"";
  };
  // The whole document, serialized in one place: keys and string values via
  // jsonStr; numbers by concatenation (a non-finite one as null, which is what
  // JSON.stringify would have written); booleans literally; anything else null.
  const toJson = (v) => {
    if (typeof v === "string") return jsonStr(v);
    if (typeof v === "number") return B.isFinite(v) ? "" + v : "null";
    if (v === true) return "true";
    if (v === false) return "false";
    let out = "";
    if (B.isArray(v)) {
      for (let i = 0; i < v.length; i++) out += (i ? "," : "") + toJson(v[i]);
      return "[" + out + "]";
    }
    if (v && typeof v === "object") {
      const ks = B.keys(v);
      for (let i = 0; i < ks.length; i++) out += (i ? "," : "") + jsonStr(ks[i]) + ":" + toJson(v[ks[i]]);
      return "{" + out + "}";
    }
    return "null";
  };
  // Every page string enters the document through here: cut so that its
  // serialized literal is at most cap chars, in one pass that stops at the
  // code unit which would push the literal past the cap.
  const str = (v, cap) => {
    let s = "";
    try { s = B.String(v); } catch (e) { s = ""; }
    let n = 2;
    for (let i = 0; i < s.length; i++) {
      const w = width(B.charCodeAt.call(s, i));
      if (n + w > cap) return { value: B.sslice.call(s, 0, i), truncated: true };
      n += w;
    }
    return { value: s, truncated: false };
  };
  const val = (v) => str(v, VALUE_CHARS).value;
  // Every page number enters through here: a non-finite value (a string the
  // page put on innerWidth, a NaN rect field, a missing property) is null and
  // named. The name list stops at NON_NUMERIC_CAP, which bounds what a page
  // with thousands of NaN rects spends of the size budget on names.
  const nonNumericFields = [];
  let nonNumericTruncated = false;
  const num = (v, name) => {
    let n = NaN;
    try { n = B.Number(v); } catch (e) { n = NaN; }
    if (B.isFinite(n)) return n;
    if (nonNumericFields.length < NON_NUMERIC_CAP) B.push.call(nonNumericFields, name); else nonNumericTruncated = true;
    return null;
  };`;
