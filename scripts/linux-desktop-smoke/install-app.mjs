#!/usr/bin/env node
// The Linux installer's own desktop step, run against a local copy of the
// update feed, for the launch tests (smoke.sh launcher and installed). It installs the
// AppImage into a home directory the way ./install.sh does, then writes the
// commands the installer gives for its AppArmor profile, for the test to run,
// and where it put the AppImage, the launcher and the launcher's log, for the
// test to start and read. Nothing here is a copy of the installer: the paths,
// the profile and the commands all come from its modules.
//
//   node install-app.mjs <home> <AppImage> <latest-linux.yml> <commands-out> <paths-out>
import { createReadStream, existsSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { DESKTOP_FEED_ROOT } from "../installer/desktop-package.mjs";
import { installLinuxDesktop, linuxDesktopPaths } from "../installer/linux-desktop.mjs";
import { apparmorProfileCommands } from "../installer/linux-install.mjs";
import { createProcessTools } from "../installer/process-tools.mjs";
import { createReporter } from "../installer/reporter.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** A fetch that serves the feed's two files from disk and refuses anything else. */
export function localFeed({ metadata, appImage }) {
  const files = new Map([
    [`${DESKTOP_FEED_ROOT}/latest-linux.yml`, metadata],
    [`${DESKTOP_FEED_ROOT}/${encodeURIComponent(basename(appImage))}`, appImage],
  ]);
  return async (url) => {
    const file = files.get(String(url));
    if (!file) return new Response(`Not in the local feed: ${url}`, { status: 404 });
    return new Response(Readable.toWeb(createReadStream(file)));
  };
}

/** The installed paths the launch test reads, one `name=path` per line, as
 *  the installer's own linuxDesktopPaths names them: the launch test keeps no
 *  copy of where the launcher sends the app's error output. */
export function installedPathsFile(paths) {
  return ["appImage", "launcher", "launchLog"].map((name) => `${name}=${paths[name]}\n`).join("");
}

async function main([home, appImage, metadata, commandsOut, pathsOut]) {
  if (!pathsOut) throw new Error("usage: install-app.mjs <home> <AppImage> <latest-linux.yml> <commands-out> <paths-out>");
  const reporter = createReporter({ ipcMode: false });
  const result = await installLinuxDesktop({
    reporter,
    processes: createProcessTools(reporter),
    env: { ...process.env, HOME: resolve(home) },
    arch: "x64",
    homeDirectory: resolve(home),
    installRoot: repoRoot,
    fetchImpl: localFeed({ metadata: resolve(metadata), appImage: resolve(appImage) }),
    retryDelayMs: 0,
  });
  if (!result.appInstalled) throw new Error("The installer's desktop step did not install the AppImage.");
  const paths = linuxDesktopPaths(resolve(home));
  if (!existsSync(paths.apparmorProfile)) throw new Error(`The installer wrote no AppArmor profile at ${paths.apparmorProfile}.`);
  writeFileSync(commandsOut, `${apparmorProfileCommands(paths.apparmorProfile)}\n`);
  writeFileSync(pathsOut, installedPathsFile(paths));
  console.log(`[smoke] installed ${paths.appImage}; the AppArmor profile's commands are in ${commandsOut}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[smoke] ${error.message}`);
    process.exitCode = 1;
  });
}
