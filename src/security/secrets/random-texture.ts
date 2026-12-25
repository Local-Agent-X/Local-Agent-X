// Random, or words? The texture of a value, for every check that has to tell a
// key's body from a name with the same alphabet. A leaf: it imports nothing.

// `Phase2-Settings-Page` and `TransformerTokenizerConfigurations` have a key's
// alphabet too. What they do not have is a key's texture: in random characters
// the kind (lower, upper, digit) changes at about 6 of 10 steps, in words
// joined together, Title Case included, at 1 to 3 of 10.

const kindOf = (code: number): number => (code >= 97 && code <= 122 ? 1 : code >= 65 && code <= 90 ? 2 : code >= 48 && code <= 57 ? 3 : 0);

/** The share of steps, inside unbroken runs of letters and digits, where the
 *  kind of character changes. */
export function kindChanges(value: string): number {
  let steps = 0;
  let changes = 0;
  for (let i = 1; i < value.length; i++) {
    const a = kindOf(value.charCodeAt(i - 1));
    const b = kindOf(value.charCodeAt(i));
    if (!a || !b) continue;
    steps++;
    if (a !== b) changes++;
  }
  return steps === 0 ? 0 : changes / steps;
}

export function hasRandomTexture(value: string): boolean {
  return /\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value) && kindChanges(value) >= 0.38;
}

/** One unbroken random run of 20 or more, or the marker OpenAI puts in its keys. */
export function hasRandomRun(value: string): boolean {
  return value.includes("T3BlbkFJ") || (value.match(/[A-Za-z0-9]{20,}/g) ?? []).some(hasRandomTexture);
}
