#!/bin/sh
set -e

case "$0" in
  */*) script_dir=${0%/*} ;;
  *) script_dir=. ;;
esac
CDPATH='' cd -- "$script_dir/.."
if [ "${1-}" = --open ]; then
  export KUROKO_OPEN_BROWSER=1
fi
exec bun run dev:web
