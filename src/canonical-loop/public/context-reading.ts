/**
 * Public sub-barrel: a chat's last context measurement. Light (a map and
 * a small file), so that what cuts a chat can import it without the loop.
 */
export { forgetSessionContextReading, keepSessionContextReading, recordSessionContextReading, resetSessionContextReadings, sessionContextReading, type SessionContextReading } from "../session-context-reading.js";
