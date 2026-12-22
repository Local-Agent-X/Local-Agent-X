/**
 * The `## Runtime` prompt section: which OS and shell the `bash` tool really
 * runs, and where a relative path lands. Pure — the builder passes in what it
 * read from the same resolvers the bash tool spawns with (resolveWindowsShell,
 * workspaceRoot, sessionWorkRootOf), so the prompt can never disagree with the
 * tool again.
 */
import { resolve } from "node:path";
import type { WindowsShellKind } from "../tools/shell-env.js";

const POSIX_VERBS =
  "Write POSIX sh: `rm`, `ls`, `mkdir -p`, `cat`, `cp`, `mv`. " +
  "NEVER `Remove-Item` / `Get-ChildItem` / `New-Item` — PowerShell cmdlets are not commands there.";

function describeShell(plat: NodeJS.Platform, winShell: WindowsShellKind | null): string {
  if (plat === "darwin") return "zsh/bash";
  if (plat !== "win32") return "bash";
  switch (winShell) {
    case "bash": return "Git Bash (POSIX sh)";
    case "pwsh": return "PowerShell 7 — no Git Bash was found; `&&`, `||`, `/dev/null` and `mkdir -p` are translated, pipes to grep/head and heredocs may fail";
    default: return "Windows PowerShell 5.1 — no Git Bash was found; `&&`, `||`, `/dev/null` and `mkdir -p` are translated, pipes to grep/head and heredocs may fail";
  }
}

/**
 * Where `bash` runs and a relative path lands. A session bound to a folder
 * (session/project-folder.ts) works there, not in the workspace: until
 * 2026-12-22 this line named the workspace for every session, so a code
 * session asked which folder it was in answered "the general workspace" and
 * passed its own folder to every command as a full path, taken from the
 * conversation because the prompt never named it.
 *
 * In a bound session a relative `workspace/…` path is not the workspace
 * (workspace/paths.ts resolveAgentPathIn anchors it at the folder), so the
 * workspace is named in full and reached by full path.
 */
function workingDirectoryLines(workspace: string, sessionFolder: string | undefined): string {
  if (sessionFolder && resolve(sessionFolder) !== resolve(workspace)) {
    return `- Working directory: ${sessionFolder} — this session's project folder, and the project the user means when they name none. \`bash\` runs there and every relative path (\`src/x.ts\`) resolves there.
- The workspace, where the user's other apps and files are: ${workspace}. Name anything outside the project folder by its full path.`;
  }
  return `- Working directory: ${workspace} — the workspace. \`bash\` runs there and every relative path (\`notes/x.md\`) resolves there, so in a shell command never prefix a path with \`workspace/\`: that names a folder INSIDE the workspace and fails.`;
}

// The install is named outright because it is NOT derivable from the
// workspace (platform-root.ts): with the workspace at ~/Documents/Local Agent
// X/workspace, an agent asked about its own code grepped "<workspace>/../src",
// a folder that does not exist (session mobile-mvjn9t8k-e2p544, 2026-10-22).
export function runtimeSection(plat: NodeJS.Platform, winShell: WindowsShellKind | null, workspace: string, install: string, sessionFolder?: string): string {
  const friendly = plat === "darwin" ? "macOS" : plat === "win32" ? "Windows" : plat === "linux" ? "Linux" : plat;
  return `## Runtime
- Platform: ${friendly} (\`process.platform === "${plat}"\`)
- Shell behind the \`bash\` tool: ${describeShell(plat, winShell)}. ${POSIX_VERBS}
${workingDirectoryLines(workspace, sessionFolder)}
- Your own install (the \`src/\`, \`config/\` and \`public/\` this prompt names): ${install}. It is not the workspace's parent folder.

Reminder: file CRUD has native tools — \`read\`, \`write\`, \`edit\`, \`delete_file\`. Prefer those over shell commands. The shell-command guidance above is for the rare case where you actually need bash (process listing, git ops, build/test runs).`;
}
