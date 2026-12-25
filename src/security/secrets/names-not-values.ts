// What stands where a credential would and is none: in code and config the right
// side of `token = …` is as often a name for the credential, or a stand-in.
// The catalog's label rules ask here (credential-patterns.ts).

/** A match of the catalog, as its entry's own rules see it. */
export interface MatchInContext {
  /** The whole match, label included. */
  whole: string;
  /** What is taken for the credential: the captured value, an address's secret
   *  part, else the whole match. */
  value: string;
  /** The name the value is assigned to, as far as the line shows it
   *  (`NEXT_PUBLIC_API_KEY`, `db.password`); "" when none stands before it. */
  name: string;
  /** What stands before the value on its line, the label included, and after it. */
  before: string;
  after: string;
}

// ── A name is not a value ──
// In code and config, the right side of `token = …` is as often a NAME for the
// credential as the credential: an environment variable, a property path, a
// placeholder, a call that fetches it. Masking a name hid it from the agent and
// registered it as a secret, so every later file or request carrying the name
// was refused, in every chat, until restart. That refused the write of a TV
// remote's pairing modules (`pairing.token`, `String(key)`, 2026-11-20) and an
// app's Firebase setup (`process.env.EXPO_PUBLIC_APPCHECK_DEBUG_TOKEN`, 32
// characters, past the old 30-letter cap, 2026-11-22). Matched case-sensitively,
// which the catalog's case-insensitive regex cannot do: `MY_DB_PASSWORD` is a
// name, `xK9_mQ2…` is not.
// A name segment: an ALL_CAPS_SNAKE name of any length, or a word of letters
// with at most three digits at its end (`apiKeyV2`). A token has digits inside
// its run (`eyJ1Ijoi…`), so a dotted key such as `pk.eyJ1…` is still a value.
const ENV_NAME = "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+";
const NAME_SEGMENT = `(?:${ENV_NAME}|[A-Za-z_$][A-Za-z_$]{0,29}[0-9]{0,3})`;
const CODE_NAME_RES: readonly RegExp[] = [
  /^\$\{/, // a template interpolation, ${{ secrets.X }}
  /^\{\{\s*[\w.-]+\s*\}\}$/, // a {{SECRET_NAME}} placeholder
  /^\$[A-Za-z_]\w*$/, // a shell variable
  /^[A-Za-z_$][\w$.]*[([]/, // a call or index: String(key), process.env["X"], os.getenv("X")
  new RegExp(`^${NAME_SEGMENT}(?:\\.${NAME_SEGMENT})+$`), // a property path
  new RegExp(`^${ENV_NAME}$`), // an environment variable's name
];

// A stand-in is not a credential either: lowercase words joined by `-` or `_`,
// no digits, one of them a placeholder word (`demo-api-key`, `your_secret_here`).
// A build worker starting its dev server with demo Firebase settings
// (`VITE_FIREBASE_API_KEY=demo-api-key`) was held for the owner's approval as
// a possible password (Shop Helper, 2026-11-27). A real key has digits or
// mixed case, so it is still read as one.
const PLACEHOLDER_VALUE = /^[a-z]+(?:[-_][a-z]+)+$/;
const PLACEHOLDER_WORD = /(?:^|[-_])(?:demo|test|testing|example|dummy|fake|placeholder|sample|changeme|your|replace|xxx+|change[-_]me)(?:[-_]|$)/;

/** Whether a Key-Value value is a stand-in, such as `demo-api-key`. */
export function isPlaceholderValue(value: string): boolean {
  const bare = value.replace(/^["'`]|["'`;)}\]]+$/g, "");
  return PLACEHOLDER_VALUE.test(bare) && PLACEHOLDER_WORD.test(bare);
}

/** Whether a Key-Value value is a name for the credential rather than the
 *  credential. The punctuation code closes a value with is not part of it. */
export function namesWhereCredentialLives(value: string): boolean {
  const unquoted = value.replace(/^`/, "");
  const bare = unquoted.replace(/[`;)}\]]+$/, "");
  return CODE_NAME_RES.some((re) => re.test(bare) || re.test(unquoted));
}
