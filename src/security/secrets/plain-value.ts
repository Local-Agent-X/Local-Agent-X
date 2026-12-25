// Is a value plainly not a secret: a switch, a number, a word, an identifier, a
// path, a host. Asked where a name says "key" and the value may still be a
// setting (`TOKEN_HEADER=X-Auth`, `S3_KEY=uploads/images`).
//
// It cannot see a credential inside an address, so it answers for none: an
// address is env-credentials.ts's to judge. Imports nothing.

const SWITCH = /^(?:true|false|yes|no|on|off|null|none|undefined|enabled|disabled)$/i;
/** A number, a count with separators, a duration or a size. */
const NUMBER = /^[+-]?\d[\d.,_:]*\s?(?:ms|s|m|h|d|w|b|kb|mb|gb|%)?$/i;
const EMAIL = /^[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}$/;
const URL_START = /^(?:jdbc:)?[a-z][a-z0-9+.-]{0,31}:\/\//i;
/** A word as names spell one, a number after it at most: `orders`, `X`, `db1`. */
const SEGMENT = /^(?:[A-Z]?[a-z]+|[A-Z]+)\d{0,3}$|^\d{1,6}$/;
/** Letters longer than this are a word only if they can be said. */
const LONG_WORD = 12;
const MAX_PLAIN = 256;

const lettersOf = (word: string): string => word.replace(/\d+$/, "").toLowerCase();
const vowelShare = (word: string): number => (lettersOf(word).match(/[aeiouy]/g)?.length ?? 0) / lettersOf(word).length;

function sayable(word: string): boolean {
  return vowelShare(word) >= 0.25 && !/[^aeiouy]{4}/.test(lettersOf(word));
}

/** A number or a switch: the value of a setting, whatever its name. */
export function isSwitchOrNumber(value: string): boolean {
  return SWITCH.test(value) || NUMBER.test(value);
}

export function isUrl(value: string): boolean {
  return URL_START.test(value);
}

/** Whether `value` is plainly not a secret. False for any address. */
export function isPlainValue(value: string): boolean {
  if (value === "" || isSwitchOrNumber(value)) return true;
  if (/\s/.test(value) || value.length > MAX_PLAIN || isUrl(value)) return false;
  if (EMAIL.test(value)) return true;
  const camel = value.replace(/([a-z])([A-Z][a-z])/g, "$1_$2");
  return camel.split(/[-_./\\:~]+/).filter(Boolean).every((s) => SEGMENT.test(s) && (s.length <= LONG_WORD || sayable(s)));
}

/** A path on disk or on a site: `./certs/dev.key`, `/run/secrets/x`, `C:\x`. */
export function isPath(value: string): boolean {
  return /^(?:\.{0,2}|~|[A-Za-z]:)[/\\][^\s]*$/.test(value);
}

/** Two or three short words with a space or a sign between: `keyboard cat`. */
const FEW_WORDS = /^[A-Za-z]+(?:[\s._-][A-Za-z]+){1,2}$/;
/** Passwords nobody would call one, longer than the rule below reaches. */
const COMMON = new Set(["administrator", "passwordpassword", "password123456"]);

/**
 * THE rule for a value that names nothing by itself: too short, a count, or one
 * common word with at most a number after it (`postgres`, `admin123`,
 * `minioadmin`, `changeme`). Such a password is known only beside its name.
 * Anything else is `strong`: mixed letters, digits and signs, a word nobody can
 * say, twelve letters or more, several words (sixteen characters of them). It
 * is recognised wherever it stands, and it is what a file's credential must be
 * to be remembered.
 */
export function isStrongValue(value: string): boolean {
  if (value.length < 8 || COMMON.has(value.toLowerCase())) return false;
  if (/^\d+$/.test(value)) return value.length >= 12;
  if (FEW_WORDS.test(value) && value.length < 16) return false;
  if (value.length >= 12) return true;
  // One word and at most a number: common, unless it has hardly a vowel in it.
  if (/^[A-Za-z]+\d{0,4}$/.test(value)) return vowelShare(value) < 0.15 || /[a-z][A-Z]/.test(value);
  return !isPlainValue(value);
}
