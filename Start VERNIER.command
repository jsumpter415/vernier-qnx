#!/bin/zsh -l
set -eu
cd "${0:A:h}"
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 20 ? 1 : 0)'; then
  print "VERNIER needs Node.js 20 or later. Install Node.js, then reopen this file."
  exit 1
fi
exec node server/server.mjs --open
