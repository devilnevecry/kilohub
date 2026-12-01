#!/bin/sh
# Kilohub stop for Linux
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec node "$DIR/../../app/bin/nk.js" stop
