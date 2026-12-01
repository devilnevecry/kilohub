#!/bin/sh
# Kilohub MCP store for macos
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
exec node "$DIR/../../bin/nk.js" store "$@"
