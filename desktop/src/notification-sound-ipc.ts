// Wires notification-sound.ts to the renderer: Settings reads and sets the
// choice, opens the file picker (several sounds at once), takes one out, and
// shows a test toast so the user hears a sound exactly as a real notification
// makes it. The skin layer reports the theme that is on (themeChanged).

import { dialog, ipcMain, type OpenDialogOptions } from "electron";
import { showNotification } from "./hotkey-notifications";
import {
  addSoundFiles,
  notificationSoundState,
  removeSoundFile,
  setNotificationSoundChoice,
  SOUND_EXTENSIONS,
  themeChanged,
} from "./notification-sound";
import { getMainWindow } from "./window";

export function setupNotificationSoundIPC(): void {
  ipcMain.handle("notification-sound-get", () => notificationSoundState());
  ipcMain.handle("notification-sound-set", (_e, choice: unknown) => setNotificationSoundChoice(choice));
  ipcMain.handle("notification-sound-choose", async () => {
    const options: OpenDialogOptions = {
      title: "Add notification sounds",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Sounds", extensions: SOUND_EXTENSIONS }],
    };
    const win = getMainWindow();
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths.length) return notificationSoundState();
    try {
      return addSoundFiles(picked.filePaths);
    } catch (e) {
      return { ...notificationSoundState(), error: (e as Error).message };
    }
  });
  ipcMain.handle("notification-sound-remove", (_e, name: unknown) => removeSoundFile(name));
  ipcMain.handle("notification-sound-theme", (_e, theme: unknown) => themeChanged(theme));
  ipcMain.handle("notification-sound-test", () => {
    showNotification("Local Agent X", "This is how a notification sounds.");
  });
}
