// A stored role, run or issue id as one segment of a request's path. Ids are
// read back from files, so one can hold "/", "?" or "#": encoded, it can only
// name its own thing, never another route.

export const UNUSABLE_ID = 'Nothing was changed: the id stored for this is not one the app can use.';

// null for an id no encoding makes safe: the browser drops an empty, "." or
// ".." segment from the path, and half a surrogate pair can't be encoded.
export function idSegment(id) {
  const text = String(id ?? '');
  if (text === '' || text === '.' || text === '..' || /\p{Surrogate}/u.test(text)) return null;
  return encodeURIComponent(text);
}
