#!/bin/sh
set -e
cd /w
for f in server.js src/*.js src/utils/*.js src/scrapers/*.js scripts/*.js; do
  node --check "$f" || { echo "SYNTAX FAIL: $f"; exit 1; }
done
echo "All JS files pass syntax check."
