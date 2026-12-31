// The smallest bytes a file of each kind starts with, for a test that needs a
// picture or a video no player will be asked to show.
export const MP4_START = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypisom"), Buffer.alloc(4)]);
export const PNG_START = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
export const JPEG_START = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12)]);
/** A playlist: text that sends whoever plays it to the address it names. */
export const PLAYLIST = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nhttp://media.example/part-1.ts\n#EXT-X-ENDLIST\n";
