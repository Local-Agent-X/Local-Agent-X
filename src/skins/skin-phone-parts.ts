/**
 * What of a skin's stylesheet the paired phone draws. The window takes the whole
 * sheet (skin-style.ts); the phone is not a web page, so it gets the parts it has a
 * native match for, read out of the same sheet: the user's message, the reply, the
 * message box and the buttons, each with its background (a colour or a gradient),
 * text colour, border, corner radius and glow. One theme then looks the same on both
 * without the agent writing it twice (owner request 2026-12-14: "on desktop we can
 * customize buttons and all kinds of stuff, not just background").
 *
 * Only a value the phone can draw as it is gets through: colours, linear gradients of
 * colours, lengths in px. A picture (url()), a var() that does not resolve, or anything
 * else is left out, never guessed at, and the phone draws its own look for that part.
 * The phone checks each value again as it reads it.
 */

export type SkinPhonePartName = "userMessage" | "reply" | "messageBox" | "button";

export interface SkinPhonePart {
  /** A colour, or a linear-gradient() of colours, as CSS. */
  background?: string;
  /** The text colour. */
  text?: string;
  border?: { width: number; color: string };
  /** Corner radius, px. */
  radius?: number;
  /** A box-shadow of px lengths and colours, as CSS: a glow. */
  shadow?: string;
}

export type SkinPhoneParts = Partial<Record<SkinPhonePartName, SkinPhonePart>>;

/** The selectors of SKIN_STYLE_HOOKS (skin-style.ts) the phone has a part for. */
export const PART_OF_SELECTOR: Readonly<Record<string, SkinPhonePartName>> = {
  ".msg.user": "userMessage",
  ".msg.assistant": "reply",
  "#input-box": "messageBox",
  ".input-btn": "button",
};

const COLOR = /^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|(rgb|hsl)a?\(\s*-?[\d.]+(deg|%)?(\s*[,/ ]\s*[\d.]+%?){2,3}\s*\)|transparent|white|black)$/i;
const PX = /^-?\d+(\.\d+)?(px)?$/;

/** Split at the commas (or spaces) that are not inside parentheses. */
function splitTop(value: string, sep: "," | " "): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const c of value) {
    if (c === "(") depth++;
    else if (c === ")") depth--;
    if (depth === 0 && (sep === "," ? c === "," : /\s/.test(c))) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const isColor = (v: string): boolean => COLOR.test(v.trim());

/** A linear-gradient the phone can draw: a direction, then colours with optional stops. */
function gradient(value: string): string | null {
  const m = /^linear-gradient\((.*)\)$/i.exec(value.trim());
  if (!m) return null;
  const args = splitTop(m[1]!, ",");
  const stops = /^(\d+(\.\d+)?deg|to( (top|bottom|left|right)){1,2})$/i.test(args[0] ?? "") ? args.slice(1) : args;
  if (stops.length < 2) return null;
  const ok = stops.every((s) => {
    const [color, ...at] = splitTop(s, " ");
    return isColor(color ?? "") && at.length <= 2 && at.every((p) => /^\d+(\.\d+)?%$/.test(p));
  });
  return ok ? value.trim() : null;
}

/** The call that starts at `at` ("name(" … its matching ")"), or null when it never closes. */
function callAt(value: string, at: number): string | null {
  let depth = 0;
  for (let i = value.indexOf("(", at); i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")" && --depth === 0) return value.slice(at, i + 1);
  }
  return null;
}

/** A background: its first linear gradient as it is, else the colour in it; nothing
 *  for a picture alone. */
function background(value: string): string | null {
  const at = value.search(/linear-gradient\(/i);
  const g = at >= 0 ? gradient(callAt(value, at) ?? "") : null;
  if (g) return g;
  const tokens = splitTop(value.replace(/url\([^)]*\)/gi, " "), " ").map((t) => t.replace(/,$/, ""));
  return tokens.find(isColor) ?? null;
}

function border(value: string): { width: number; color: string } | null {
  const parts = splitTop(value, " ");
  const width = parts.find((p) => PX.test(p));
  const color = parts.find(isColor);
  if (!width || !color || /^none$/i.test(parts[0] ?? "")) return null;
  return { width: parseFloat(width), color };
}

/** A box-shadow made of px lengths, colours and inset, each layer. */
function shadow(value: string): string | null {
  if (/^none$/i.test(value.trim())) return null;
  const layers = splitTop(value, ",");
  const ok = layers.length > 0 && layers.every((l) => {
    const tokens = splitTop(l, " ");
    return tokens.filter(isColor).length <= 1 && tokens.every((t) => isColor(t) || PX.test(t) || /^inset$/i.test(t));
  });
  return ok ? value.trim() : null;
}

/** var(--name) and var(--name, fallback) from :root, or null when one does not resolve. */
function resolveVars(value: string, vars: ReadonlyMap<string, string>, depth = 0): string | null {
  if (!value.includes("var(")) return value;
  if (depth > 4) return null;
  let failed = false;
  const out = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (_m, name: string, fallback?: string) => {
    const v = vars.get(name) ?? fallback?.trim();
    if (v === undefined) failed = true;
    return v ?? "";
  });
  return failed ? null : resolveVars(out, vars, depth + 1);
}

/** The sheet's plain rules, comments and at-rules (@font-face, @media…) taken out. */
function rules(css: string): Array<{ selectors: string[]; decls: Array<[string, string]> }> {
  let sheet = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // An at-rule with a block, nested blocks included: drop it whole.
  for (let at = sheet.search(/@[\w-]+[^{;]*\{/); at >= 0; at = sheet.search(/@[\w-]+[^{;]*\{/)) {
    let i = sheet.indexOf("{", at) + 1;
    for (let depth = 1; i < sheet.length && depth > 0; i++) depth += sheet[i] === "{" ? 1 : sheet[i] === "}" ? -1 : 0;
    sheet = sheet.slice(0, at) + sheet.slice(i);
  }
  const out: Array<{ selectors: string[]; decls: Array<[string, string]> }> = [];
  for (const m of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1]!.split(",").map((s) => s.trim().replace(/\s+/g, " "));
    const decls = m[2]!.split(";").flatMap((d): Array<[string, string]> => {
      const colon = d.indexOf(":");
      if (colon < 0) return [];
      return [[d.slice(0, colon).trim().toLowerCase(), d.slice(colon + 1).replace(/!important/i, "").trim()]];
    });
    out.push({ selectors, decls });
  }
  return out;
}

/** Apply one declaration to a part, when the phone can draw its value. */
function apply(part: SkinPhonePart, prop: string, value: string): void {
  if (prop === "background" || prop === "background-color" || prop === "background-image") {
    const bg = prop === "background-image" ? gradient(value) : background(value);
    if (bg) part.background = bg;
  } else if (prop === "color" && isColor(value)) part.text = value;
  else if (prop === "border") {
    const b = border(value);
    if (b) part.border = b;
  } else if (prop === "border-color" && isColor(value) && part.border) part.border = { ...part.border, color: value };
  else if (prop === "border-radius") {
    const r = splitTop(value, " ")[0] ?? "";
    if (PX.test(r)) part.radius = Math.min(64, Math.max(0, parseFloat(r)));
  } else if (prop === "box-shadow") {
    const s = shadow(value);
    if (s) part.shadow = s;
  }
}

/** The parts of a checked stylesheet the phone draws; empty when it styles none. */
export function skinPhoneParts(css: string): SkinPhoneParts {
  const all = rules(css);
  const vars = new Map<string, string>();
  for (const r of all) {
    if (!r.selectors.includes(":root")) continue;
    for (const [p, v] of r.decls) if (p.startsWith("--")) vars.set(p, v);
  }
  const parts: SkinPhoneParts = {};
  for (const r of all) {
    for (const sel of r.selectors) {
      const name = PART_OF_SELECTOR[sel];
      if (!name) continue;
      const part = (parts[name] ??= {});
      for (const [prop, raw] of r.decls) {
        const value = resolveVars(raw, vars);
        if (value !== null) apply(part, prop, value);
      }
      if (Object.keys(part).length === 0) delete parts[name];
    }
  }
  return parts;
}
