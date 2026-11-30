import { installLinuxDesktop } from "./linux-desktop.mjs";
import { installMacDesktop } from "./mac-desktop.mjs";
import { installWindowsDesktop } from "./windows-desktop.mjs";

const DETAIL = {
  darwin: "Signed desktop app download and install",
  win32: "Signed desktop app download and install",
  linux: "Desktop app (AppImage) download, SHA-512 check and install",
};

export async function runDesktopStep(context) {
  const { reporter, platform = process.platform } = context;
  if (!reporter.step("desktop", DETAIL[platform] ?? null)) {
    return reporter.resumedStepResult("desktop") || { appInstalled: false, appBuildPath: null };
  }
  let result = { appInstalled: false, appBuildPath: null };
  if (platform === "darwin") result = await installMacDesktop(context);
  else if (platform === "win32") result = await installWindowsDesktop(context);
  else if (platform === "linux") result = await installLinuxDesktop(context);
  reporter.stepDone("desktop", result);
  return result;
}
