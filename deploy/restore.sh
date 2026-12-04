#!/usr/bin/env bash
set -euo pipefail

root="${REST_BOT_HOME:-$HOME/rest-bot}"
dump="${1:?Pass an archive produced by pg_dump}"
target="${2:?Pass a new database name, for example booking_restore}"
[[ "$target" =~ ^booking_restore(_[a-z0-9]+)?$ ]]
exec 9>"$root/deploy.lock"
flock -x 9
release="$(readlink -f "$root/current")"
compose=(docker compose --env-file "$root/.env" -f "$release/compose.yml")
"${compose[@]}" exec -T db pg_restore -l < "$dump" > /dev/null
"${compose[@]}" exec -T db createdb -U booking "$target"
"${compose[@]}" exec -T db pg_restore -U booking -d "$target" \
  --single-transaction --exit-on-error --no-owner < "$dump"
"${compose[@]}" exec -T db psql -U booking -d "$target" -v ON_ERROR_STOP=1 \
  -c 'SELECT version_num FROM alembic_version; SELECT count(*) FROM reservations;'
