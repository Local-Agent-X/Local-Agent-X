// Is a value plainly not a secret: a switch, a number, a word, an identifier, a
// path, a host, an address with nothing secret in it. Asked where a name says
// "credential" and the value may still be a setting (`PRIMARY_KEY=order_id`,
// `TOKEN_HEADER=X-Auth`, `S3_KEY=uploads/images`), and of a vault value before
// it refuses a write (a region, a project's name).
//
// Imports nothing: the registry and the catalog both read it.

const SWITCH = /^(?:true|false|yes|no|on|off|null|none|undefined|enabled|disabled)$/i;
/** A number, a count with separators, a duration or a size. */
const NUMBER = /^[+-]?\d[\d.,_:]*\s?(?:ms|s|m|h|d|w|b|kb|mb|gb|%)?$/i;
const EMAIL = /^[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}$/;
const URL_START = /^[a-z][a-z0-9+.-]{0,31}:\/\//i;
/** A word as names spell one, a number after it at most: `orders`, `X`, `db1`. */
const SEGMENT = /^(?:[A-Z]?[a-z]+|[A-Z]+)\d{0,3}$|^\d{1,6}$/;
/** Letters longer than this are a word only if they can be said. */
const LONG_WORD = 12;
const MAX_PLAIN = 256;

function sayable(word: string): boolean {
  const letters = word.replace(/\d+$/, "").toLowerCase();
  if (letters.length <= LONG_WORD) return true;
  return (letters.match(/[aeiouy]/g)?.length ?? 0) / letters.length >= 0.25 && !/[^aeiouy]{4}/.test(letters);
}

/** A number or a switch: the value of a setting, whatever its name. */
export function isSwitchOrNumber(value: string): boolean {
  return SWITCH.test(value) || NUMBER.test(value);
}

/** Whether `value` is plainly not a secret. An address is judged only as an
 *  address: whether it carries a credential is the caller's to ask first. */
export function isPlainValue(value: string): boolean {
  if (value === "" || isSwitchOrNumber(value)) return true;
  if (/\s/.test(value)) return false;
  if (URL_START.test(value)) return true;
  if (value.length > MAX_PLAIN) return false;
  if (EMAIL.test(value)) return true;
  const camel = value.replace(/([a-z])([A-Z][a-z])/g, "$1_$2");
  return camel.split(/[-_./\\:~]+/).filter(Boolean).every((s) => SEGMENT.test(s) && sayable(s));
}

/** Long enough, and unlike anything ordinary, to be recognised wherever it
 *  stands: only such a value refuses a write or is remembered from a file. */
export function isStrongSecret(value: string): boolean {
  return value.length >= 12 && !isPlainValue(value);
}
