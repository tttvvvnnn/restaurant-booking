#!/usr/bin/env bash
set -euo pipefail
umask 077

root="${REST_BOT_HOME:-$HOME/rest-bot}"
release_id="${1:?Pass the release ID}"
[[ "$release_id" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]]
release="$root/releases/$release_id"
mkdir -p "$release" "$root/backups"

exec 9>"$root/deploy.lock"
flock -x 9
tar -xf "$root/upload-$release_id.tar" -C "$release"

compose_release() {
  local dir="$1"
  shift
  (
    # shellcheck source=/dev/null
    source "$dir/images.env"
    export API_IMAGE WEB_IMAGE
    docker compose --env-file "$root/.env" -f "$dir/compose.yml" "$@"
  )
}

previous="$(readlink -f "$root/current" || true)"
configuration="$(docker compose --env-file "$root/.env" -f "$release/compose.yml" config --format json |
  python3 -c 'import json, sys; c = json.load(sys.stdin); print(c["name"]); print(c["services"]["api"]["environment"]["PUBLIC_URL"])')"
mapfile -t deployment <<< "$configuration"
case "$root" in
  "$HOME/rest-bot") [[ "${deployment[0]}" == restaurant-booking ]] ;;
  "$HOME/rest-bot-staging") [[ "${deployment[0]}" == restaurant-booking-staging ]] ;;
  *) exit 2 ;;
esac
public_url="${deployment[1]}"
[[ "$public_url" =~ ^https://[^/]+/?$ ]]

telegram_args=()
if docker compose --env-file "$root/.env" -f "$release/compose.yml" config --format json |
  python3 -c 'import json, sys; sys.exit(not bool(json.load(sys.stdin)["services"]["api"]["environment"]["BOT_TOKEN"]))'; then
  telegram_args=(--profile telegram)
fi
compose_release "$release" "${telegram_args[@]}" --profile maintenance pull
if [[ -f "$previous/compose.yml" ]]; then
  dump="$root/backups/before-$release_id-$(date -u +%Y%m%dT%H%M%SZ).dump"
  compose_release "$previous" exec -T db pg_dump -U booking -d booking -Fc > "$dump.partial"
  compose_release "$previous" exec -T db pg_restore -l < "$dump.partial" > /dev/null
  mv "$dump.partial" "$dump"
fi

# Миграции main должны сохранять совместимость с предыдущим релизом.
compose_release "$release" run --rm migrate
if compose_release "$release" "${telegram_args[@]}" up -d --wait --wait-timeout 120 &&
   curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 \
     --max-time 10 "${public_url%/}/api/health/ready"; then
  ln -sfn "$release" "$root/current"
  exit 0
fi

if [[ -f "$previous/compose.yml" ]]; then
  echo "Release failed; restarting $previous" >&2
  compose_release "$previous" "${telegram_args[@]}" up -d --wait --wait-timeout 120
else
  compose_release "$release" "${telegram_args[@]}" stop api web
fi
exit 1
