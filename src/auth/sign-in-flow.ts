/**
 * What every interactive subscription sign-in here keeps to, whoever began it: one that was
 * replaced, cancelled or timed out stores nothing, even when the provider is answering it at
 * that moment, and neither does one whose starter no longer wants it stored. Each flow asks
 * assertMayStore right before it writes, with nothing awaited in between.
 */

export interface SignInStartOptions {
  /** Asked right before the tokens are written: false drops them. */
  mayStore?: () => boolean;
}

/** A sign-in that began. `flow` names it, so that finishing or cancelling one never reaches another. */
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

export function assertMayStore(isCurrent: boolean, mayStore?: () => boolean): void {
  if (!isCurrent || mayStore?.() === false) throw new SignInEndedError();
}
