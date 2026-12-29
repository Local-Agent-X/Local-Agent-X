/**
 * Public sub-barrel: a chat's last context measurement. Light (one in-memory
 * map), so the compact route can import it without the loop.
 */
export { forgetSessionContextReading, sessionContextReading, type SessionContextReading } from "../session-context-reading.js";
