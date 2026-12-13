#!/bin/sh
# Typecheck, the tests that cover the change, the build, then the commit.
L=zz-scratch/verify.log
: > "$L"
[ -f zz-gate-e2e.ts ] && mv zz-gate-e2e.ts zz-scratch/
npm run docs:map >> "$L" 2>&1
echo "== tsc $(date +%H:%M:%S)" >> "$L"
node_modules/.bin/tsc --noEmit >> "$L" 2>&1; TSC=$?
echo "tsc exit $TSC" >> "$L"
echo "== vitest $(date +%H:%M:%S)" >> "$L"
node_modules/.bin/vitest run src/agency/ src/tool-execution/ > zz-scratch/vitest.log 2>&1
echo "vitest exit $? at $(date +%H:%M:%S)" >> "$L"
sed 's/\x1b\[[0-9;]*m//g' zz-scratch/vitest.log | grep -E "Test Files|Tests  |FAIL|failed\)" | sort -u | head -30 >> "$L"
echo "== build $(date +%H:%M:%S)" >> "$L"
npm run build > zz-scratch/build.log 2>&1; BUILD=$?
echo "build exit $BUILD at $(date +%H:%M:%S)" >> "$L"
[ $BUILD -ne 0 ] && grep -v "^$" zz-scratch/build.log | tail -25 >> "$L"
if [ $TSC -eq 0 ] && [ $BUILD -eq 0 ]; then
  git add src/agency docs >> "$L" 2>&1
  git -c user.name=Peter -c user.email=peter@pmajlabs.local commit -q \
    -m "fix(agency): the merge gate blames a branch only for a difference it caused, and keeps one it cannot attribute" \
    -m "A test that fails only in whole runs is excused when the base fails it under its own load or a second whole run of the branch passes it, and is otherwise held as not settled. A passing test counts as gone only when two runs of the base name it alike; a name that changes from run to run is matched by its place. A passing test the branch skips keeps it. Only the base's whole run sets the suite's limit. The gate installs a checkout whose install did not finish before running its tests." >> "$L" 2>&1
  echo "commit exit $?" >> "$L"
fi
git log --oneline -2 >> "$L" 2>&1
git status --short >> "$L" 2>&1
echo "== real names $(date +%H:%M:%S)" >> "$L"
for n in 1 2; do
  node_modules/.bin/vitest run --reporter=json --outputFile=zz-scratch/r$n.json test/named-files-seam.test.ts test/synthetic-sessions.test.ts src/data-lineage/path-command-session-taint.test.ts > /dev/null 2>&1
done
node_modules/.bin/tsx zz-scratch/zz-compare.ts >> "$L" 2>&1
echo "== done $(date +%H:%M:%S)" >> "$L"
