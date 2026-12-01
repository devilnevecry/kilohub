#!/bin/sh
# Kilohub CLI for the current shell session (no absolute paths stored)
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
case "$(uname -s)" in
  Darwin) OS=macos ;;
  *) OS=linux ;;
esac
PATH="$DIR/$OS:$PATH"
export PATH
echo "Kilohub CLI доступен: kilo (выбор), kilo1..kilo5"
