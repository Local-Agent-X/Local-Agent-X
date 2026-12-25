// Formats a vendor gives to a thing's own name: random-looking, and passed
// around by design. The one list. Looking random hides a value of a dotenv file
// (env-credentials.ts); a value in one of these does not look random, it looks
// like what it is.

type Standing =
  /** An identifier whatever name it stands under: a coin's address in `USDC_TOKEN`. */
  | "always"
  /** Half of a pair that a send is asked about: hidden under any name,
   *  remembered under none. */
  | "half"
  /** One often kept under its secret's name: hidden there and shown under an
   *  identifier's (`TWILIO_API_KEY_SID`), remembered under none. */
  | "misnamed"
  /** An identifier, unless its name says credential: some keys are UUIDs. */
  | "unnamed";

const FORMATS: ReadonlyArray<readonly [what: string, standing: Standing, format: RegExp]> = [
  ["an Ethereum address", "always", /^0x[0-9a-f]{40}$/i],
  ["a Stripe object", "always", /^(?:price|prod|cus|sub|acct|plan|si|in|pi|pm|seti|promo|txr|we|ca)_[A-Za-z0-9]{14,40}$/],
  ["a Twilio object", "always", /^(?:AC|MG|VA|PN|SM|MM|ZS|IS|KS|CA|RE|AP|WA|CH|CN|HX|EH)[0-9a-f]{32}$/],
  ["a SendGrid template", "always", /^d-[0-9a-f]{32}$/],
  ["an OpenAI object", "always", /^(?:asst|vs|org|proj|file|thread|run|ft|ftjob)[-_][A-Za-z0-9]{16,40}$/],
  ["an AWS resource", "always", /^(?:i|subnet|vpc|sg|ami|vol|eni|igw|rtb|snap|eipalloc|nat|lt)-[0-9a-f]{8,17}$/],
  ["an AWS name", "always", /^arn:aws[\w-]*:/],
  ["a Google OAuth client", "always", /^\d{6,}-[a-z0-9]{20,40}\.apps\.googleusercontent\.com$/],
  ["a Twilio API key's id", "misnamed", /^SK[0-9a-f]{32}$/],
  ["an AWS access key's id", "half", /^(?:AKIA|ASIA)[A-Z0-9]{16}$/],
  ["a UUID", "unnamed", /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i],
  ["a commit", "unnamed", /^[0-9a-f]{40}$/i],
  ["a Cognito client", "unnamed", /^[0-9a-z]{26}$/],
];

export function identifierStanding(value: string): Standing | null {
  if (value.length > 256) return null;
  return FORMATS.find(([, , format]) => format.test(value))?.[1] ?? null;
}
