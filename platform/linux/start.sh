#!/bin/sh
# Kilohub one-click launcher for Linux
cd "$(dirname "$0")/../../app" || exit 1
exec node bin/launch.js "$@"
