/**
 * What every interactive subscription sign-in here keeps to, whoever began it: one that was
 * replaced, cancelled or timed out stores nothing, even when the provider is answering it at
 * that moment, and neither does one whose starter no longer wants it stored. Each flow asks
 * assertMayStore right before it writes, with nothing awaited in between. A replaced one is
 * remembered by its state, so that the page or the paste it still ends on can say why.
 */
import type { SignInProvider } from "./sign-in-notice.js";

export interface SignInStartOptions {
  /** Asked right before the tokens are written: false drops them. */
  mayStore?: () => boolean;
  /** Start only if no other one of this provider is being exchanged (SignInBusyError). */
  waitsItsTurn?: boolean;
}

/** A sign-in that began. `flow` (its state) names it, so that finishing or cancelling one never reaches another. */
export interface StartedSignIn {
  authUrl: string;
  flow: string;
}

/** The sign-in meant is over, or another took its place: nothing was stored. */
export class SignInEndedError extends Error {
  constructor(message = "This sign-in has ended. Start again.") {
    super(message);
    this.name = "SignInEndedError";
  }
}

/** The provider is answering another sign-in, which this one would have ended. */
export class SignInBusyError extends Error {
  constructor() {
    super("Another sign-in is being finished. Wait a moment.");
    this.name = "SignInBusyError";
  }
}

export const REPLACED_SIGN_IN = "Another sign-in was started after this one, so this one has ended. Finish the newer one, or start again.";

/** The last few flows another one replaced. Their states are random, so only their own page or paste brings one back. */
const replaced = new Set<string>();
const MAX_REPLACED = 20;

/** The user's browser or paste brought back the state of a sign-in that another one replaced. */
export function wasReplaced(flow: string | null | undefined): boolean {
  return !!flow && replaced.has(flow);
}

const exchanging = new Map<SignInProvider, number>();

/** Call right before a new sign-in takes the place of the waiting one, `current`. */
export function takePlaceOf(current: string | undefined, provider: SignInProvider, { waitsItsTurn }: SignInStartOptions): void {
  if (waitsItsTurn && exchanging.get(provider)) throw new SignInBusyError();
  if (!current) return;
  replaced.add(current);
  if (replaced.size > MAX_REPLACED) replaced.delete(replaced.values().next().value!);
}

/** Trade a code for tokens; until that settles, one that waits its turn does not start. */
export async function exchangeSignIn<T>(provider: SignInProvider, trade: () => Promise<T>): Promise<T> {
  exchanging.set(provider, (exchanging.get(provider) ?? 0) + 1);
  try {
    return await trade();
  } finally {
    exchanging.set(provider, exchanging.get(provider)! - 1);
  }
}

const signOuts = new Map<SignInProvider, number>();

/** The user signed out of `provider`: what was under way for it until now stores nothing. */
export function noteSignedOut(provider: SignInProvider): void {
  signOuts.set(provider, (signOuts.get(provider) ?? 0) + 1);
}

/** Call before asking the provider; the answer says whether the user has signed out since. */
export function watchSignOut(provider: SignInProvider): () => boolean {
  const before = signOuts.get(provider);
  return () => signOuts.get(provider) !== before;
}

export const SIGNED_OUT_MEANWHILE = "You signed out while this was under way, so nothing was stored.";

export function assertMayStore(flow: string, isCurrent: boolean, mayStore?: () => boolean): void {
  if (!isCurrent || mayStore?.() === false) throw new SignInEndedError(wasReplaced(flow) ? REPLACED_SIGN_IN : undefined);
}
