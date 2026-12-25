// The settings of a credential file that is no dotenv file: JSON, INI, netrc,
// npmrc. Every `name`, sign or space, and value in it, wherever it stands.
//
// One pass. A pattern that also reads the quoted value looks for its closing
// quote from each opening one, and a file of escaped quotes that never close
// (`\"\"\"…`) made each look run to its limit (3.5 s for under 1 MB). So where
// the closing quote of a value opened here is, is worked out once for the text,
// from its end.

import type { Setting } from "../security/secrets/index.js";

const NAME = /(?<![\w.-])([A-Za-z_][\w.-]{0,127})["']?[ \t]{0,16}(?:[=:]|[ \t])[ \t]{0,16}/g;
const BARE = /[^\s"',;}]{1,16384}/y;
const MAX_VALUE = 16_384;

/** For each offset, where a double-quoted value read from there closes; -1 when
 *  its line ends first. */
function closingQuotes(text: string): Int32Array {
  const closes = new Int32Array(text.length + 2).fill(-1);
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    closes[i] = c === 0x22 ? i : c === 0x0a ? -1 : c === 0x5c ? (text.charCodeAt(i + 1) === 0x0a ? -1 : closes[i + 2]) : closes[i + 1];
  }
  return closes;
}

export function settingsInText(text: string): Setting[] {
  const closes = text.includes('"') ? closingQuotes(text) : null;
  const found: Setting[] = [];
  NAME.lastIndex = 0;
  for (let m = NAME.exec(text); m; m = NAME.exec(text)) {
    const at = NAME.lastIndex;
    const quote = text[at];
    let value: string | null = null;
    let end = at;
    if (quote === '"') {
      const close = closes![at + 1];
      if (close !== -1 && close - at <= MAX_VALUE) {
        const raw = text.slice(at + 1, close);
        try { value = JSON.parse(`"${raw}"`) as string; } catch { value = raw; }
        end = close + 1;
      }
    } else if (quote === "'") {
      const close = text.indexOf("'", at + 1);
      const raw = close === -1 || close - at > MAX_VALUE ? null : text.slice(at + 1, close);
      if (raw !== null && !raw.includes("\n")) { value = raw; end = close + 1; }
    } else {
      BARE.lastIndex = at;
      value = BARE.exec(text)?.[0] ?? null;
      end = at + (value?.length ?? 0);
    }
    // With no value the name is read again as what it may be: the next one's.
    if (value === null) NAME.lastIndex = m.index + m[1].length;
    else { found.push({ name: m[1], value }); NAME.lastIndex = end; }
  }
  return found;
}
