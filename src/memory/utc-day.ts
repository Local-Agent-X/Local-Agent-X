/** The UTC day of `d` (YYYY-MM-DD), as daily-log files and imported chunks are dated.
 *  The day shown to the model for a stored moment is the local one: localDate. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** The last instant of the UTC day of `d`: "until <day>" includes that whole day. */
export const endOfUtcDay = (d: Date): Date => new Date(new Date(d).setUTCHours(23, 59, 59, 999));
