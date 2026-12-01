#!/bin/sh
# Kilohub one-click launcher for macOS
cd "$(dirname "$0")/../.." || exit 1
exec node bin/launch.js "$@"
