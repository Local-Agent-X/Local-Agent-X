// The disk as the compiler sees it for one project: every question the
// TypeScript API asks about a file or folder goes through here.
//
// A project's own files name other files (a reference path, a tsconfig's
// `extends`, `files`, `include`, `paths`, `typeRoots`, an import), and the
// compiler looks for each. One that names another computer is answered "not
// there" from its spelling, since on Windows the look itself contacts that
// computer. The computer the project is on is the project's own.

import { resolve } from "node:path";
import ts from "typescript";
import { onOtherComputerThan } from "../security/layer/local-path.js";

/** What a language service, a tsconfig parse and a module resolution read the disk with. */
export type ProjectDisk = Required<Pick<ts.LanguageServiceHost, "fileExists" | "readFile" | "readDirectory" | "directoryExists" | "getDirectories" | "realpath">>
  & { useCaseSensitiveFileNames: boolean };

/** The disk for the project in folder `home`. */
export function projectDisk(home: string): ProjectDisk {
  const far = (path: string): boolean => onOtherComputerThan([home], resolve(home, path));
  return {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: (path) => !far(path) && ts.sys.fileExists(path),
    readFile: (path, encoding) => (far(path) ? undefined : ts.sys.readFile(path, encoding)),
    directoryExists: (path) => !far(path) && ts.sys.directoryExists(path),
    getDirectories: (path) => (far(path) ? [] : ts.sys.getDirectories(path)),
    realpath: (path) => (far(path) ? path : ts.sys.realpath?.(path) ?? path),
    readDirectory(path, extensions, excludes, includes, depth) {
      // The walk starts at each include that names a folder of its own.
      const near = includes?.filter((include) => !far(resolve(path, include)));
      // No include at all would mean everything under `path`.
      if (far(path) || (includes?.length && !near?.length)) return [];
      return ts.sys.readDirectory(path, extensions, excludes, near, depth);
    },
  };
}
