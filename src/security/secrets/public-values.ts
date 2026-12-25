// Values that look like a credential and are public by design: the service
// that issues one means every visitor to have it. A public value is still
// masked where a guess masks it (command output, a dotenv file's keys-only
// view); it is not masked in a file the model reads, because the model edits
// what it read, and a mask in place of the value breaks the edit or replaces
// the user's key.
//
// This is the one list of them. Rules that read the NAME a value stands under
// (`NEXT_PUBLIC_`, `VITE_`, `EXPO_PUBLIC_`, … ship the value to every browser)
// are a later change and belong here too. Built-in sign-ins' client IDs are
// integrations/public-client-ids.ts.

const PUBLIC_FORMATS: readonly RegExp[] = [
  /^AIza[\w-]{35}$/, // Google's browser key (Maps, Firebase): restricted by site, not by secrecy
  /^pk_(?:live|test)_/, // Stripe's publishable key
  /^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]*$/, // a JWT: a Supabase anon key is one, and nothing in its format says which
];

/** Whether `value` is in a format its issuer publishes. */
export function isPublicFormat(value: string): boolean {
  return PUBLIC_FORMATS.some((format) => format.test(value));
}
