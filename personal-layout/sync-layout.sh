#!/bin/sh
set -eu
usage() { printf '%s\n' 'Usage: sync-layout.sh [--link] [--reload]' 'Copy this layout to HERDR_APP_HOME/layouts (default: ~/.config/herdr-app/layouts), backing up an existing destination. --link installs a symlink instead; --reload invokes herdr-app after synchronization.'; }
link=false
reload=false
for arg in "$@"; do
  case "$arg" in
    --link) link=true ;;
    --reload) reload=true ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/my-main-board.json
dest_dir=${HERDR_APP_HOME:-"$HOME/.config/herdr-app"}/layouts
dest=$dest_dir/my-main-board.json
backup_dir=${HERDR_APP_HOME:-"$HOME/.config/herdr-app"}/layout-backups
[ -f "$src" ] || { printf '%s\n' 'Source layout missing' >&2; exit 1; }
mkdir -p "$dest_dir"
if [ -e "$dest" ] || [ -L "$dest" ]; then
  if "$link" && [ -L "$dest" ] && [ "$(readlink "$dest")" = "$src" ]; then
    :
  elif ! "$link" && [ ! -L "$dest" ] && cmp -s "$src" "$dest"; then
    :
  else
    mkdir -p "$backup_dir"
    backup=$backup_dir/my-main-board.json.bak.$(date +%Y%m%d%H%M%S)
    n=0
    while [ -e "$backup" ] || [ -L "$backup" ]; do n=$((n+1)); backup=$backup_dir/my-main-board.json.bak.$(date +%Y%m%d%H%M%S).$n; done
    mv "$dest" "$backup"
    if "$link"; then ln -s "$src" "$dest"; else cp "$src" "$dest"; fi
    printf 'Backed up to %s\n' "$backup"
  fi
else
  if "$link"; then ln -s "$src" "$dest"; else cp "$src" "$dest"; fi
fi
if "$reload"; then herdr-app do layout.switch --name main && herdr-app do layout.switch --name my-main-board; fi
printf 'Synchronized %s\n' "$dest"
