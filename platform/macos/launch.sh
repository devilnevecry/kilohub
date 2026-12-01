#!/bin/sh
# Kilohub one-click launcher for macOS
cd "$(dirname "$0")/../../app" || exit 1
exec node bin/launch.js "$@"
