#!/bin/sh
# Kilohub one-click launcher for macOS (double-click .command)
cd "$(dirname "$0")/../../app" || exit 1
exec node bin/launch.js "$@"
