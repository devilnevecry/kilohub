#!/bin/sh
# Kilohub offline setup (no server required)
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec node "$DIR/../../app/bin/setup.js" "$@"
