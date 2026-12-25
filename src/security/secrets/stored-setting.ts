// Is a value the owner keeps in the vault plainly a setting, which may be
// written into a file? The owner put it in the vault, so it is a secret unless
// a fact says it is not, and doubt refuses: a wrong refusal says which entry it
// is about, a wrong yes writes the owner's password into a project.
//
//   - public by its own format, or a vendor's identifier;
//   - a region, or a bare host;
//   - an address that is its origin and words, with nothing in its path, its
//     query or after its `#` that could be the caller's key;
//   - words under an entry that names a project or another thing of the cloud's
//     (`GCP_PROJECT=my-gcp-project-prod`);
//   - one word of letters under an entry that names a user of a public site
//     (`GITHUB_USER=octocat`).
//
// `WIFI_NAME=sunshine`, `DB_USER=admin` and `GMAIL_ACCOUNT=…` are refused: an
// entry called for a thing with a password often holds the password.

import { identifierStanding } from "./identifier-formats.js";
import { isPlainValue, isUrl } from "./plain-value.js";
import { isPublicValue } from "./public-values.js";

const REGION = /^(?:us|eu|ap|sa|ca|me|af|il|mx|cn|europe|asia|australia|northamerica|southamerica|africa)-(?:gov-)?(?:[a-z]{2,12}-?){1,2}\d{1,2}[a-z]?$/;
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|dev|app|co|ai|us|uk|eu|de|fr|ca|cloud|tech|site|shop|store|online|xyz|me|gg|so|sh|run|internal|local|lan|localhost|test|example)(?::\d{1,5})?$/;
const LOCAL = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d{1,5})?$/;
const CLOUD_THING = /(?:^|_)(?:PROJECT|REGION|BUCKET|ORG|ORGANIZATION|TEAM|WORKSPACE|CLUSTER|NAMESPACE|ENVIRONMENT)$/i;
const PUBLIC_SITE_USER = /^(?:GITHUB|GITLAB|BITBUCKET|DOCKER|DOCKERHUB|NPM|TWITTER|X|INSTAGRAM|YOUTUBE|TWITCH|REDDIT|LINKEDIN|HUGGINGFACE|HF)_(?:USER|USERNAME|HANDLE|LOGIN|ORG|OWNER)$/i;

/** A word or a version, as a path or a query spells one: `rest`, `v1`, `require`. */
const wordOnly = (part: string): boolean => part.length <= 24 && !/%/.test(part) && isPlainValue(part);

function isBareAddress(value: string): boolean {
  let url: URL;
  try { url = new URL(value.replace(/^jdbc:/i, "")); } catch { return false; }
  if (url.password !== "" || (url.username !== "" && !/^[a-z]{1,12}$/.test(url.username))) return false;
  if (!url.pathname.split("/").every(wordOnly)) return false;
  // Read off the text: a parser drops what it cannot decode.
  return value.split(/[?#]/).slice(1).every((part) => part.split("&").every((pair) => pair.split("=").every(wordOnly)));
}

/** What may stand before a value and say nothing of its own: a scheme, or whose
 *  it is (`me:`, an access key's id). */
function isPreamble(text: string): boolean {
  const user = /^([^\s:]{1,64}):$/.exec(text)?.[1];
  return text === "" || /^(?:Bearer|Basic|Token|Bot)$/i.test(text) || (user !== undefined && (isPlainValue(user) || isPublicValue(user) || identifierStanding(user) !== null));
}

/** Is `whole` just `part` as somebody wrote it down: in quotes, with a line's
 *  end, after `Bearer` or a user's name, or in an address with no other secret?
 *  Whoever may send the part gives nothing more away with the whole. */
export function addsNothingTo(part: string, whole: string): boolean {
  const pieces = whole.split(part);
  if (pieces.length !== 2) return false;
  const [before, after] = pieces.map((piece) => piece.replace(/^[\s"'`]+|[\s"'`]+$/g, ""));
  // As a password it goes with its colon; anywhere else a word stands for it.
  if (isUrl(before)) return isBareAddress(before.endsWith(":") && after.startsWith("@") ? before.slice(0, -1) + after : `${before}x${after}`);
  return after === "" && isPreamble(before);
}

export function isStoredSetting(name: string, value: string): boolean {
  if (isPublicValue(value) || identifierStanding(value) === "always") return true;
  if (isUrl(value)) return isBareAddress(value);
  if (REGION.test(value) || HOST.test(value) || LOCAL.test(value)) return true;
  if (CLOUD_THING.test(name)) return isPlainValue(value) && !/[A-Z\s]/.test(value);
  return PUBLIC_SITE_USER.test(name) && /^[a-z]{1,12}$/i.test(value);
}
