#!/bin/sh
# Kilohub CLI account launcher (no server required)
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec node "$DIR/../../app/bin/nk.js" run "$@"
