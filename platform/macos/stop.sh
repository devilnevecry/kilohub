#!/bin/sh
# Kilohub stop for macOS
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec node "$DIR/../../bin/nk.js" stop
