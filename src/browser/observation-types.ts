/**
 * Shared observation result types — DurableRef, ObservationDegradation, and the
 * BrowserObservation shape both browser backends produce. Split out of
 * observation.ts, which keeps the ObservationRegistry; the registry re-exports
 * these so existing `from "./observation.js"` imports keep working unchanged.
 */
import type { Obstruction } from "./modal-detector.js";
import type { CapturedDialog } from "./dialog-handler.js";
import type { IframeInfo } from "./iframe-detector.js";
import type { StableIds } from "./stable-ids.js";
import type { FramePlace } from "./ref-frame.js";
import type { PageFacts } from "./page-facts.js";

export interface DurableRef {
  id: number;
  signature: string;
  role: string;
  name: string;
  /** Only the beginning of the control's name is in `name` (extract-name.ts). */
  nameCut?: boolean;
  /** All of a button's name that was cut, for the gates that judge it; the list the agent
   *  reads has `name`. */
  wholeName?: string;
  /** Tells a control with no name from another with none (extract-name.ts). */
  mark?: string;
  tag: string;
  type: string;
  xpath: string;
  inViewport: boolean;
  lastSeen: number;
  rect: { x: number; y: number; width: number; height: number };
  /** Durable identifiers observed on the element (unique id, test hook, HTML
   *  name, placeholder). Both resolution chains match these EXACTLY before
   *  falling back to the fuzzy role+name / text / xpath / coords chain, which
   *  is what makes a re-rendered form field still addressable. Absent when the
   *  element carries no durable identity. See stable-ids.ts. */
  ids?: StableIds;
  /** Live form-control state (checked / filled / disabled) surfaced in the
   *  ref line. Booleans only — never the field value. Absent for elements with
   *  no meaningful state. */
  state?: { checked?: boolean; disabled?: boolean; filled?: boolean };
  /** Set when the element lives inside a same-origin iframe. Carries the
   *  iframe's `src` URL (or "" for srcdoc / about:blank). */
  frameUrl?: string;
  /** Which document it is in (ref-frame.ts); absent when that is not known. */
  frame?: FramePlace;
  /** How many controls of its document had its role and name (ref-fit.ts). */
  alike?: number;
  /** Where that document is now. */
  frameAt?: string;
  /** What it shows, where it is announced as something else. */
  shows?: string;
  /** What tells it from others of its name: the text of its row, and which it is of
   *  them (control-facts.ts). */
  row?: string;
  nth?: number;
  /** Why it cannot be pressed as it is, when that is certain (usable.ts). */
  unusable?: string;
  /** A link that only goes to another page (link-leaves.ts). */
  leaves?: boolean;
}

/** A sub-scan that failed during observe. The observation still returns
 *  (fail-soft), but format() must render the failure loudly — an "elements"
 *  entry means the ref list is incomplete/absent, NOT that the page is empty. */
export interface ObservationDegradation {
  op: "elements" | "obstructions" | "iframes";
  reason: string;
}

export interface BrowserObservation {
  url: string;
  title: string;
  isInitial: boolean;
  /** A native dialog holds the page, so this is what was known before it. */
  held?: true;
  full?: DurableRef[];
  added: DurableRef[];
  removed: DurableRef[];
  changed: Array<{ before: DurableRef; after: DurableRef }>;
  offscreenCount: number;
  totalCount: number;
  /** All current refs — used by format() to resolve obstruction button XPaths to refs. */
  currentRefs: DurableRef[];
  /** The live control an action on ref `id` finds again when the page no longer
   *  lists that number, without acting on it. Undefined when there is none. */
  resolveRef?(id: number): DurableRef | undefined;
  /** Whether a control of exactly this name was in the list the agent was shown,
   *  now or in an earlier look at this site. */
  wasListed?(name: string): boolean;
  /** Every current ref with inViewport===true, present on BOTH the initial and
   *  diff paths (unlike `full`, which is initial-only). observe.ts groups THIS
   *  into role buckets so a scroll — which adds nothing to the DOM, it just
   *  brings offscreen elements into view — still lists the controls now on
   *  screen instead of an empty diff. Optional so hand-built observations (in
   *  tests) stay valid; the registry always populates it. */
  viewport?: DurableRef[];
  /** True on a diff observation whose DOM was otherwise unchanged (nothing
   *  added/removed/changed) but whose set of in-viewport refs differs from the
   *  previous scan — i.e. the page was scrolled. Lets format() report the scroll
   *  instead of a misleading "Page unchanged". */
  viewportChanged?: boolean;
  obstructions: Obstruction[];
  dialogs: CapturedDialog[];
  crossOriginIframes: IframeInfo[];
  /** The page's declared language and whether it takes card details. Absent
   *  means UNKNOWN (the scan failed, twice), never "takes no card". */
  page?: PageFacts;
  /** Present (non-empty) when a sub-scan failed this observation. */
  degraded?: ObservationDegradation[];
}

/** A registry snapshot as persisted across a restart (ObservationRegistry
 *  serialize/restore). */
export interface SerializedRegistry {
  refs: DurableRef[];
  nextId: number;
  observationCount: number;
  lastUrl: string;
}
