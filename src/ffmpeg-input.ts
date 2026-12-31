/**
 * What ffmpeg and ffprobe may open when they are given a media file: that file,
 * and nothing it names. They pick a reader by what a file holds, not by its
 * name, and some readers are for lists that name more files to open (a stream
 * playlist, a cut list), so a clip that is really a list would send them to
 * another file or another computer.
 *
 * Every run that reads a file takes its input arguments from here
 * (ffmpeg-input.test.ts). A run that records the screen, the camera or the
 * microphone names a device, not a file, and does not.
 */

/** The containers a recording or a clip comes in, by ffmpeg's names for their
 *  readers; each keeps its sound and picture in the one file. The extensions
 *  the tools take are in tools/shared/media-formats.ts. */
const CONTAINERS = "mov,matroska,avi,mp3,wav,ogg,flac,aac,asf,aiff,amr,mpegts,mpeg";

/** ffmpeg's name for what is written to its input. */
export const FFMPEG_STDIN = "pipe:0";

/** The input arguments for one media file, or for FFMPEG_STDIN. */
export function onlyThisInput(source: string): string[] {
  return ["-protocol_whitelist", source === FFMPEG_STDIN ? "pipe" : "file", "-format_whitelist", CONTAINERS, "-i", source];
}
