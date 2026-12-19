// GENERATED from src/desktop-contract/exit-codes.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// Exit codes the server child uses to tell Electron main something other than
// "crashed". Main keys its recovery on them (desktop/src/server-process.ts).

/** EX_TEMPFAIL: another LAX server already owns the pidfile. Not a crash —
 *  main shows the "already running" recovery instead of restarting into the
 *  same refusal. */
export const EXIT_ALREADY_RUNNING = 75;

/** The server undid an update at boot while running the update's own code:
 *  it exits so main starts it again on the restored files, at once and not
 *  counted as a crash. */
export const EXIT_RELAUNCH_AFTER_ROLLBACK = 76;
