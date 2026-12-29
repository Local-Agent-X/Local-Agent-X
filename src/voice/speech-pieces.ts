// Cutting text a voice cannot take in one go. Never inside a word or a number:
// "$12.50" cut at its dot was read as "12 dollars" and "50".

/** Where one sentence ends and the next begins: a closing mark with space
 *  after it, or a full-width one, which has none. */
const SENTENCE_BREAK = /(?<=[.!?]["'”’)\]]*)\s+|(?<=[。！？])/u;

/** `text` cut into pieces of at most `max` characters, at sentence ends; a
 *  longer sentence at its last space, and one with none (a script written
 *  without spaces) at `max`. Every character but the spaces cut at is kept. */
export function splitForSpeech(text: string, max: number): string[] {
  const pieces: string[] = [];
  let piece = "";
  const close = (): void => { if (piece) pieces.push(piece); piece = ""; };
  for (const sentence of text.split(SENTENCE_BREAK)) {
    let rest = sentence.trim();
    if (!rest) continue;
    if (piece && piece.length + 1 + rest.length <= max) { piece += ` ${rest}`; continue; }
    close();
    while (rest.length > max) {
      const space = rest.lastIndexOf(" ", max);
      const cut = space > 0 ? space : max;
      pieces.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).trimStart();
    }
    piece = rest;
  }
  close();
  return pieces;
}
