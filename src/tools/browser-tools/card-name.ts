/**
 * A name the page wrote, as an approval card shows it. The card puts it
 * between straight double quotes, so none of its own may look like the one
 * that ends it, and nothing in it may be hidden or turn the text around it.
 */

const NAME_MAX = 120;
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu;
/** Every mark that reads as a double quote, two single ones in a row included. */
const DOUBLE_QUOTE = /["\u00AB\u00BB\u02BA\u02DD\u02EE\u05F4\u201C-\u201F\u2033\u2036\u275D\u275E\u2E42\u301D-\u301F\u3003\uFF02\u{1F676}-\u{1F678}]|[\u0027\u0060\u00B4\u2018-\u201B\u2032\u2035]{2,}/gu;

/** The name without control, direction-changing and invisible characters, on one line. */
export function visibleName(name: string): string {
  return name.replace(/[\p{Cc}\s]+/gu, " ").replace(HIDDEN, "").replace(/ {2,}/g, " ").trim();
}

/** The same, ready to stand between double quotes on a card, and bounded. */
export function cardName(name: string): string {
  const shown = [...visibleName(name).replace(DOUBLE_QUOTE, "'")];
  return shown.length > NAME_MAX ? `${shown.slice(0, NAME_MAX - 1).join("")}…` : shown.join("");
}
