// The one way the app restarts itself to finish an update, whoever asked: the
// page's Quit & Relaunch or the agent's apply_update. A desktop shell update
// already downloaded goes in with the same restart, so it never needs its own.
import { app } from "electron";

import { installReadyShellUpdate } from "./native-updater";
import { setQuitting, stopServer } from "./server-process";

export async function relaunchApp(): Promise<void> {
  if (await installReadyShellUpdate()) return;
  setQuitting(true);
  await stopServer();
  app.relaunch();
  app.exit(0);
}
