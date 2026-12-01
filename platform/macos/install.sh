#!/bin/sh
# Kilohub installer (no server required)
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec node "$DIR/../../app/bin/install.js" "$@"
