#!/bin/sh
# Kilohub installer for macOS (double-click .command)
cd "$(dirname "$0")" || exit 1
node app/bin/install.js "$@"
status=$?
if [ $status -ne 0 ]; then
  echo
  printf 'Нажми Enter, чтобы закрыть окно…'
  read -r _
fi
exit $status
