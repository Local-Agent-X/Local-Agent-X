// Which folders belong to Windows rather than to a person, for the folder picker of
// a paired phone (folder-reach.ts). Decided by where a folder is, never by its name
// alone: C:\Windows is one, D:\projects\windows is not. On other systems none is.
//
// Windows says itself where most of them are, in the environment: its own folder,
// ProgramData, Program Files (installed programs, where only an administrator may
// write, so nobody keeps a project there) and AppData. No variable names the ones it
// makes at the top of a drive, so those are listed here, and count only there. Their
// hidden and system attributes would say it too, but Node reads neither, and asking
// another program for each folder would slow the listing.
//
// A workspace or a saved code folder inside one of them stays: it is not hidden, nor
// is anything in it. The folder a saved one is in opens too (it is a place to start
// from, code-folder-places.ts) and shows nothing else.
//
// Judging a path asks the disk nothing, so the answer never says whether it exists.

import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { onDiskPath } from "../../security/layer/on-disk-name.js";
import { pathIsWithin } from "../../security/layer/path-within.js";

/** What Windows, its installer, its store and its disk check make at the top of any drive. */
const ON_ANY_DRIVE = /^(\$recycle\.bin|system volume information|config\.msi|msocache|\$windows\.~(bt|ws)|windowsapps|wpsystem|wudownloadcache|onedrivetemp|found\.\d{3})$/i;
/** What it makes only on the drive it is on; elsewhere "Recovery" may well be a person's. */
const ON_WINDOWS_DRIVE = /^(recovery|perflogs|windows\.old(\.\d{3})?|\$winreagent|\$sysreset|\$getcurrent)$/i;
/** How Windows spells an 8.3 name, which only the disk can turn into the real one. */
const SHORT_NAME_PART = /~\d/;

/** A folder of the system's: as the environment spells it, and as the disk does. */
interface SystemPlace {
  spelled: string;
  real: string;
}

export class SystemFolders {
  private readonly windowsDrive = parse(process.env.SystemRoot ?? "").root.toLowerCase();
  private readonly places = process.platform === "win32" ? this.reportedPlaces() : [];
  private readonly kept: string[];
  private readonly holdingSaved: string[];

  /** `workspace` as the disk spells it; `saved`, the code folders the user added, as they were saved. */
  constructor(workspace: string, saved: string[]) {
    const savedInside = saved.map((folder) => this.asListed(folder)).filter((folder) => this.isSystems(folder));
    this.kept = [workspace, ...savedInside].filter((folder) => this.isSystems(folder));
    this.holdingSaved = savedInside.map((folder) => dirname(folder));
  }

  /** Whether a listing leaves out the folder at `path`, spelled as the disk spells it. */
  hides(path: string): boolean {
    return this.isSystems(path) && !this.kept.some((folder) => pathIsWithin(folder, path));
  }

  /** Whether the folder at `path` may be opened: one that is shown, or that a saved code folder is in. */
  opens(path: string): boolean {
    return !this.hides(path) || this.holdingSaved.some((folder) => relative(folder, path) === "");
  }

  private isSystems(path: string): boolean {
    if (process.platform !== "win32") return false;
    if (this.places.some(({ real }) => pathIsWithin(real, path))) return true;
    const { root } = parse(path);
    const top = path.slice(root.length).split(sep)[0];
    return ON_ANY_DRIVE.test(top) || (this.onWindowsDrive(path) && ON_WINDOWS_DRIVE.test(top));
  }

  private reportedPlaces(): SystemPlace[] {
    const { env } = process;
    const reported = [
      env.SystemRoot, env.ProgramData, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432,
      join(homedir(), "AppData"), env.APPDATA, env.LOCALAPPDATA,
      // The profile Windows copies for a new user, beside the one every user shares.
      env.PUBLIC && join(dirname(env.PUBLIC), "Default"),
    ];
    return reported
      // A whole drive is never the system's, whatever a variable was set to.
      .filter((path): path is string => !!path && isAbsolute(path) && parse(path).root !== path)
      .map((spelled) => ({ spelled, real: this.onWindowsDrive(spelled) ? onDiskPath(spelled) : spelled }));
  }

  /** Where a saved folder is as a listing spells it. The disk is asked only about a
   *  short name, and only on Windows' own drive: another may be one that is gone. */
  private asListed(folder: string): string {
    if (SHORT_NAME_PART.test(folder) && this.onWindowsDrive(folder)) return onDiskPath(folder);
    const place = this.places.find(({ spelled }) => pathIsWithin(spelled, folder));
    return place ? join(place.real, relative(place.spelled, folder)) : folder;
  }

  private onWindowsDrive(path: string): boolean {
    return parse(path).root.toLowerCase() === this.windowsDrive;
  }
}
