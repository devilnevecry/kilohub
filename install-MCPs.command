#!/bin/sh
# Kilohub MCP store for macOS (double-click .command)
cd "$(dirname "$0")" || exit 1
node bin/nk.js store "$@"
status=$?
if [ $status -ne 0 ]; then
  echo
  printf 'Press Enter, to close this window…'
  read -r _
fi
exit $status
