#!/usr/bin/env bash
set -euo pipefail
umask 077

root="${REST_BOT_HOME:-$HOME/rest-bot}"
destination="${1:?Pass the configured backup directory}"
mkdir -p "$destination"
exec 9>"$root/deploy.lock"
flock -x 9
release="$(readlink -f "$root/current")"
target="$destination/booking-$(date -u +%Y%m%dT%H%M%SZ).dump"
compose=(docker compose --env-file "$root/.env" -f "$release/compose.yml")
tmp="$(mktemp "$destination/.booking-XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
"${compose[@]}" exec -T db pg_dump -U booking -d booking -Fc > "$tmp"
"${compose[@]}" exec -T db pg_restore -l < "$tmp" > /dev/null
mv "$tmp" "$target"
printf '%s\n' "$target"
