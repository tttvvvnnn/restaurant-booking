#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$HOME/rest-bot-staging/public-sites"
operation="${1:?backup or verify}"
id="${2:?bar or italia}"
case "$id" in bar) site=beer-bar;; italia) site=restaurant;; *) exit 2;; esac
test -f "$HOME/rest-bot-staging/.env"
read -r image revision < "$root/$site/current"
[[ "$image" =~ ^ghcr\.io/tttvvvnnn/restaurant-booking/public-$site@sha256:[0-9a-f]{64}$ ]]
uid="$(id -u):$(id -g)"
work="$(mktemp -d "$root/.restore.XXXXXXXX")"
lease=
cleanup() {
  if [[ -n "$lease" ]]; then rmdir "$lease"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$root/backups"
if [[ "$operation" == backup ]]; then
  lock="$root/content/$id/.publishing"
  mkdir "$lock"
  lease="$lock"
  archive="$work/content.tar.gz"
  tar --exclude="$id/.publishing" -czf "$archive" -C "$root/content" "$id"
  rmdir "$lease"
  lease=
elif [[ "$operation" == verify ]]; then
  filename="${3:?backup filename}"
  [[ "$filename" =~ ^$id-[0-9]{8}T[0-9]{6}Z-[a-zA-Z0-9]{8}\.tar\.gz$ ]]
  archive="$root/backups/$filename"
else
  exit 2
fi
# Recover into a disposable path first. A backup should come from this staging host.
mkdir "$work/content"
tar -xzf "$archive" --no-same-owner --no-same-permissions -C "$work/content"
docker run --rm --network none --user "$uid" --read-only -v "$work/content:/content:ro" \
  "$image" node tools/content.mjs verify "$id"
if [[ "$operation" == backup ]]; then
  destination="$root/backups/$id-$(date -u +%Y%m%dT%H%M%SZ)-${work##*.}.tar.gz"
  mv -T -- "$archive" "$destination"
  printf '%s\n' "$destination"
fi
