#!/bin/sh
# Times each postinstall step of this checkout, to see which one an install waits on.
log=zz-probe-postinstall.log
stamp() { echo "$(date +%H:%M:%S) $1" >> "$log"; }
: > "$log"
stamp "build:ari start"
npm run build:ari > zz-probe-ari.out 2>&1; stamp "build:ari exit $?"
stamp "tsc start"
node_modules/.bin/tsc > zz-probe-tsc.out 2>&1; stamp "tsc exit $?"
stamp "bundle-server start"
node scripts/bundle-server.mjs > zz-probe-bundle.out 2>&1; stamp "bundle-server exit $?"
stamp "copy-bundled-assets start"
node scripts/copy-bundled-assets.mjs > zz-probe-copy.out 2>&1; stamp "copy-bundled-assets exit $?"
stamp "install-git-hooks skipped (writes the shared hooks folder)"
stamp "done"
