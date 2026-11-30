#!/bin/sh
# `tempest` launcher shipped inside Tempest.app at
# Contents/Resources/app/bun/tempest. The Homebrew cask's postflight puts a
# shim on PATH that execs it. It locates the bundle relative to its own
# resolved path (following symlinks) and runs the bundled CLI on the bundled
# Bun runtime.
#
# Inside Tempest terminals the managed shim at ~/.config/tempest/bin/tempest
# comes first on PATH and is used instead.

self="$0"
while [ -L "$self" ]; do
  target=$(readlink "$self")
  case "$target" in
    /*) self="$target" ;;
    *) self="$(dirname "$self")/$target" ;;
  esac
done

dir=$(cd "$(dirname "$self")" && pwd -P) || exit 1
bun="$dir/../../../MacOS/bun"

if [ ! -x "$bun" ]; then
  echo "tempest: bundled Bun runtime not found at $bun" >&2
  exit 1
fi

exec "$bun" "$dir/tempest-cli.js" "$@"
