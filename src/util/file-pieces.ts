/** An open file of any size, a piece at a time: the app goes on in between, and no
 *  more than a piece of it is held. */
import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { setImmediate as othersFirst } from "node:timers/promises";

const PIECE = 1024 * 1024;

/** The pieces of the file open at `fd`, from its start. Each is a buffer of its own. */
export async function* filePieces(fd: number, size = PIECE): AsyncGenerator<Buffer> {
  for (let at = 0; ;) {
    const piece = Buffer.allocUnsafe(size), got = readSync(fd, piece, 0, size, at);
    if (got === 0) return;
    at += got;
    yield piece.subarray(0, got);
    await othersFirst();
  }
}

/** The sha256 of the file open at `fd`. `each`: sees every piece as it goes by. */
export async function digestOfOpenFile(fd: number, each?: (piece: Buffer) => void): Promise<string> {
  const hash = createHash("sha256");
  for await (const piece of filePieces(fd)) { hash.update(piece); each?.(piece); }
  return hash.digest("hex");
}
