#!/bin/sh
# Kilohub: forwarder to the per-OS installer in platform/
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
case "$(uname -s)" in
  Darwin) OS=macos ;;
  *) OS=linux ;;
esac
exec "$DIR/platform/$OS/install.sh" "$@"
