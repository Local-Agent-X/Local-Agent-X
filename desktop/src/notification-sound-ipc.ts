// Wires notification-sound.ts to the renderer: Settings reads and sets the
// choice, opens the file picker, and shows a test toast so the user hears the
// sound exactly as a real notification makes it.

import { dialog, ipcMain, type OpenDialogOptions } from "electron";
import { showNotification } from "./hotkey-notifications";
import {
  adoptSoundFile,
  notificationSoundState,
  setNotificationSoundChoice,
  SOUND_EXTENSIONS,
} from "./notification-sound";
import { getMainWindow } from "./window";

export function setupNotificationSoundIPC(): void {
  ipcMain.handle("notification-sound-get", () => notificationSoundState());
  ipcMain.handle("notification-sound-set", (_e, choice: unknown) => setNotificationSoundChoice(choice));
  ipcMain.handle("notification-sound-choose", async () => {
    const options: OpenDialogOptions = {
      title: "Choose a notification sound",
      properties: ["openFile"],
      filters: [{ name: "Sounds", extensions: SOUND_EXTENSIONS }],
    };
    const win = getMainWindow();
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths[0]) return notificationSoundState();
    try {
      return adoptSoundFile(picked.filePaths[0]);
    } catch (e) {
      return { ...notificationSoundState(), error: (e as Error).message };
    }
  });
  ipcMain.handle("notification-sound-test", () => {
    showNotification("Local Agent X", "This is how a notification sounds.");
  });
}
