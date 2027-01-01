// What is known about a value taken for a secret, and what may be done with it.
//
// THE one table (docs/adr/0004). Whatever finds such a value says what the
// finding rests on; whatever acts on one asks here, by the name of what it is
// about to do. Nothing decides from a match's type or a pattern's name
// (evidence-readers.test.ts), so a change of policy is a change to a row below
// and to its pin in evidence.test.ts.
//
// The same evidence does not have the same effect in every lane, and the rows
// say so: each lane is a row of its own, as it behaves, not as it should.
//
// A leaf: it imports nothing, so anything may import it, the logger's masker
// included (error-text-mask.test.ts).

/** What a finding rests on. */
export type SecretEvidence =
  // ── Facts: the value itself is known ──
  /** The vault or the app holds it (known-secrets.ts). */
  | "held"
  /** Read from a project's dotenv file or a command's output, and proven a
   *  credential there (env-secrets.ts). */
  | "sourced"
  /** An output masker hid it once, by what said it is a credential: the name of its
   *  field or record, a format a vendor confirms (row `seen:for-a-fact`). */
  | "seen"
  /** An output masker hid it once, by a guess: a label beside it, a prefix. Nobody
   *  vouches for it. */
  | "guessed"
  /** The page an evaluate script ran on holds it: that page's secret, not the user's. */
  | "page-held"
  /** The value of a field, or of a store's record, that is named as a credential. */
  | "field"
  // ── Shapes ──
  /** A vendor's whole key format, bounds and texture included, so that nothing
   *  else can be it. Hidden in a file too, and registered nowhere: the format
   *  finds it again wherever it goes. */
  | "exact"
  /** A value with the structure a vendor confirms, a JWT or a private key's
   *  block: a key, or an example of one. */
  | "format"
  /** A vendor's prefix over a body nobody confirms: a guess. */
  | "prefix"
  /** A line that says a credential is near and holds none of it. */
  | "marker"
  /** A database address that carries a credential. */
  | "connection"
  /** What stands beside a credential's label: `password=`, `Bearer`, `user:pass@`. */
  | "label"
  /** One of the shapes above, seen only once the text is decoded or normalized, or
   *  in the middle of a longer word (inside-word.ts). */
  | "disguised-format"
  | "disguised-guess"
  // ── Guesses ──
  /** Random-looking text. */
  | "random"
  /** A dotenv file's setting that is hidden to be careful: random-looking, or a
   *  password that is also a common word. */
  | "setting-guess"
  // ── Unknown ──
  /** Encoded content too large to look inside (docs/adr/0006). */
  | "uninspected";

/** A finding: what it rests on first, which is what it is named and judged by,
 *  and what else was found in the very same text, which speaks for it wherever
 *  the first has no say. A label over an encoded key is a label, and still a key
 *  the day a label alone counts for nothing. */
export interface SecretFinding {
  evidence: SecretEvidence;
  also?: SecretEvidence[];
}

/** Note that the text of `finding` rests on this as well. */
export function restsAlsoOn(finding: SecretFinding, evidence: readonly SecretEvidence[]): void {
  const more = evidence.filter((e) => e !== finding.evidence && !finding.also?.includes(e));
  if (more.length > 0) finding.also = [...(finding.also ?? []), ...new Set(more)];
}

/** Values the registry holds. */
const KNOWN = ["held", "sourced", "seen", "guessed"] as const;
/** What only the full scan finds, not the registry's own pass. */
const SHAPES = ["exact", "format", "prefix", "marker", "connection", "label", "disguised-format", "disguised-guess"] as const;
/** Everything scanForSecrets can report, and the same less what only looks random. */
const NOT_RANDOM = [...KNOWN, ...SHAPES, "uninspected"] as const;
const ANY = [...NOT_RANDOM, "random"] as const;

/**
 * Each effect, and the evidence that has it. Evidence a lane's own scan never
 * produces is left out of its row.
 */
const EFFECTS = {
  // ── Hidden from the model, in place ──
  /** A command's output, a response body, mail, memory and database rows. */
  "hide:output": [...KNOWN, "page-held", "field", "exact", "format", "prefix", "connection", "label", "disguised-format", "disguised-guess", "setting-guess", "uninspected"],
  /** A file read, a search, a page: a shape there is the content being worked on. */
  "hide:file": [...KNOWN, "exact", "uninspected"],
  /** A dotenv template's text. */
  "hide:template": [...KNOWN, "exact", "format", "prefix", "disguised-format", "disguised-guess", "uninspected"],
  /** A template's values that the dotenv file beside it holds too. */
  "hide:beside-template": ["sourced"],
  /** An entry of the open page's storage, wherever an evaluate result shows it. */
  "hide:page-storage": [...KNOWN, "exact", "format", "prefix", "connection", "label", "disguised-format", "disguised-guess", "uninspected"],
  /** Event logs, transcripts, a self-edit's report (redactSecrets). */
  "hide:record": ANY,
  /** Chat display, memory, metadata: the shapes in them (redact). */
  "hide:display": ["exact", "format", "prefix", "marker", "connection", "label"],
  /** Memory, transcripts, metadata, wrapped web content: the registry's values
   *  in them (redactKnownSecrets). */
  "hide:known": KNOWN,
  /** Provider errors and log lines (maskErrorText): both, and what only stands
   *  in a credential's place. */
  "hide:error-text": [...KNOWN, "exact", "format", "prefix", "marker", "connection", "label"],
  // ── Whole content withheld ──
  /** A work root's own env file, else shown as written. */
  "withhold:work-root-env": NOT_RANDOM,
  /** A dotenv template sent with a call, copied for an undo or taken for a
   *  workspace: judged as a credential file. Reading one is hide:template. */
  "refuse:template-file": [...ANY, "setting-guess"],
  /** A command's output, when the value can reach a program that re-wraps it. */
  "withhold:reshaped": ["sourced"],
  // ── Registered: masked and refused from then on, in every chat ──
  /** By the masker, as `seen` or `guessed`. What the registry already holds is not registered again. */
  "remember:output": ["field", "format", "prefix", "connection", "label", "disguised-format", "disguised-guess", "uninspected"],
  /** Which of them as `seen`: anything here it rests on is more than a guess. */
  "seen:for-a-fact": ["field", "exact", "format", "connection", "disguised-format", "uninspected"],
  "remember:file": ["uninspected"],
  "remember:template": [],
  /** By a credential file's own mask, under that file. */
  "remember:env-file": ["sourced"],
  // ── Refused ──
  /** Text put in a file (held-secret-write-gate.ts). */
  "refuse:write": ["held"],
  /** A shell command, in any chat. */
  "refuse:command": [...KNOWN, "uninspected"],
  /** A shell command, in a chat that read untrusted content. */
  "refuse:tainted-command": NOT_RANDOM,
  /** The bytes a tool is putting on the wire. */
  "refuse:wire": [...KNOWN, "uninspected"],
  /** A file sent with a call. */
  "refuse:attachment": ANY,
  /** The text inside a file that is no text, sent from a chat restricted after a
   *  leak: a picture or a document has random-looking runs of its own. */
  "refuse:bytes": NOT_RANDOM,
  /** What goes to the user's own phone or chat app, a picture's text included. */
  "refuse:user-channel": ANY,
  /** A screenshot, for a value visible on the page. */
  "refuse:screenshot": NOT_RANDOM,
  /** The same, for a value in a field that holds a credential. */
  "refuse:screenshot-credential-field": ANY,
  // ── Held for a person ──
  /** A push or a deploy: a red finding in its review. */
  "hold:publish": ANY,
  /** The same, in a file that may be no part of the deploy: sent back to the agent
   *  to take out first, where a guess goes straight to the user. */
  "hold:publish-outside": ["held", "sourced", "seen", "exact", "format"],
  /** In a call that would leave the machine, in a chat with somebody there: put to
   *  them once, where it is otherwise refused (pasted-secret-gate.ts). Nobody
   *  vouches for one, so it may be no secret. */
  "hold:known-guess": ["guessed"],
  /** A self-edit's merge. */
  "hold:self-edit": ANY,
  // ── The chat ──
  /** A tool's result scores toward cutting the chat off from outside. */
  "restrict:result": ["exact", "format", "prefix", "marker", "label"],
  /** So does a send that already went out, and its result is withheld. */
  "restrict:sent": ANY,
  /** An outbound call keeps the taint labels the kernel denies on. */
  "keep-taint": NOT_RANDOM,
  /** With a cleared value inside it (typed by the user, or approved for this
   *  send), it is not cleared with it. A fact only: what an output masker caught
   *  is as often the text around the value (`T&grant_type=…`). */
  "outlive:cleared-part": ["held", "sourced"],
  // ── Copies ──
  /** An undo copy is sealed and short-lived. */
  "seal:undo-copy": ANY,
} as const satisfies Record<string, readonly SecretEvidence[]>;

export type SecretEffect = keyof typeof EFFECTS;

/** A send, judged before it is made: refused, put to the user, or passed. */
const SEND: Readonly<Record<SecretEvidence, "refuse" | "ask" | "pass">> = {
  held: "refuse", sourced: "refuse", seen: "refuse", guessed: "refuse", uninspected: "refuse",
  exact: "ask", format: "ask", prefix: "ask", marker: "ask", connection: "ask", label: "ask", "disguised-format": "ask", "disguised-guess": "ask", random: "ask",
  // The scan of a send finds none of these.
  "page-held": "pass", field: "pass", "setting-guess": "pass",
};

/**
 * What clears a finding before any effect is asked about, and which findings it
 * can clear.
 */
const CLEARANCES = {
  /** The value is public by its own format (public-values.ts), in a file being
   *  read or in the output of a command whose own file has it as a setting. */
  public: ["exact", "format", "prefix", "connection", "label"],
  /** The command's own file has the value as an ordinary setting. */
  "ordinary-setting": ["label"],
  /** The site the call goes to showed the agent this text (site-provenance.ts). */
  "shown-by-site": ["random"],
  /** The user typed the value that stands there (user-given.ts): never one
   *  that is held, nor what nobody could look inside. */
  "user-typed": ["sourced", "seen", "guessed", ...SHAPES, "random"],
} as const satisfies Record<string, readonly SecretEvidence[]>;

export type SecretClearance = keyof typeof CLEARANCES;

const setsOf = <K extends string>(rows: Readonly<Record<K, readonly SecretEvidence[]>>): ReadonlyMap<string, ReadonlySet<SecretEvidence>> =>
  new Map(Object.entries<readonly SecretEvidence[]>(rows).map(([name, evidence]) => [name, new Set(evidence)]));
const EFFECT_SETS = setsOf(EFFECTS);
const CLEARANCE_SETS = setsOf(CLEARANCES);

const allOf = (of: SecretEvidence | SecretFinding): readonly SecretEvidence[] => (typeof of === "string" ? [of] : [of.evidence, ...(of.also ?? [])]);

/** Does this finding, by anything it rests on, have this effect? */
export function hasSecretEffect(of: SecretEvidence | SecretFinding, effect: SecretEffect): boolean {
  return allOf(of).some((evidence) => EFFECT_SETS.get(effect)!.has(evidence));
}

/** Does everything the scan can report have this effect? Then a scan that is not
 *  clean is the answer, whatever it found. */
export function hasEffectWhateverFound(effect: SecretEffect): boolean {
  return ANY.every((evidence) => hasSecretEffect(evidence, effect));
}

/** What a send carrying such a finding meets: the answer for what it rests on
 *  first, and only when that is to pass, the strictest of the rest. */
export function sendVerdict(of: SecretEvidence | SecretFinding): "refuse" | "ask" | "pass" {
  const [first, ...rest] = allOf(of).map((evidence) => SEND[evidence]);
  if (first !== "pass") return first;
  return rest.includes("refuse") ? "refuse" : rest.includes("ask") ? "ask" : "pass";
}

/** Can this clear such a finding, everything it rests on included? */
export function canClearSecret(of: SecretEvidence | SecretFinding, by: SecretClearance): boolean {
  return allOf(of).every((evidence) => CLEARANCE_SETS.get(by)!.has(evidence));
}

/** Does this effect need the full scan, or are the registry's own pass and the
 *  exact formats' enough? */
export function readsShapes(effect: SecretEffect): boolean {
  return [...SHAPES, "random" as const].some((evidence) => evidence !== "exact" && hasSecretEffect(evidence, effect));
}

/** Every effect and clearance there is, for the test that pins each cell. */
export const SECRET_EFFECTS = Object.keys(EFFECTS) as SecretEffect[];
export const SECRET_CLEARANCES = Object.keys(CLEARANCES) as SecretClearance[];
